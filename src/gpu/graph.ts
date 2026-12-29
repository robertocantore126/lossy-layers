import { flag, flagNumber } from '../core/flags';
import { memoryBudgetMb } from '../core/budget';
import { intersect, rect, roundOut, union, type Rect } from '../core/rect';
import { DEFAULT_LIGHT, styleIsActive, type GlobalLight } from '../effects/style';
import { usesGlobalLight } from '../effects/ops';
import { styleReach, styleSpread } from '../effects/render';
import type { DocState, Layer } from '../core/types';
import type { TiledSurface } from '../core/tiles/surface';
import type { GpuPlane } from './styleEffects';
import { destroyTexture } from './resources';
import { TILE } from '../core/tiles/surface';
import { boundsOf, type Affine, maxScaleOf, placementOf } from '../core/transform';
import { childrenIndex } from '../core/layerTree';

/** `scale` per axis: `scaleY`, when given, differs (a layer stretched by a free transform). */
export interface NodeImage { body: GPUTexture; below: GpuPlane[]; above: GpuPlane[]; x: number; y: number; scale: number; scaleY?: number;
  /** A stand-in placed as above, then turned with its layers: from where the document was to where it is. */
  turn?: Affine }
/** The global light, for a layer with an effect that follows it: turning it made all the others again as well. */
const litBy = (l: Layer, doc: Pick<DocState, 'globalLight'>): GlobalLight | undefined => usesGlobalLight(l.styles) ? doc.globalLight ?? DEFAULT_LIGHT : undefined;
interface SceneNode {
  kind: Layer['kind'];
  pixelsSurface?: TiledSurface;
  maskSurface?: TiledSurface;
  pixelsTilesVersion?: number;
  maskTilesVersion?: number;
  pixelsTiles?: Map<number, number>;
  maskTiles?: Map<number, number>;
  pixelsWidth?: number;
  pixelsHeight?: number;
  pixelsFill?: number;
  maskWidth?: number;
  maskHeight?: number;
  maskFill?: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
  blend: Layer['blend'];
  visible: boolean;
  clip?: boolean;
  passThrough?: boolean;
  maskEnabled: boolean;
  styles: Layer['styles'];
  adjustment?: string;
  lightAngle?: number;
  lightAltitude?: number;
  width: number;
  height: number;
  children?: number[];
  version: number;
  bounds: Rect | null;
  damage: Rect | null;
  /** The layer object this node was last built from (stable scenes only). */
  layer?: Layer;
  /** A styled leaf's content box when its pixels last changed (leafInfo's sig). */
  box?: string;
  /** N2: 64-bit content fingerprint (built field-by-field; excludes own x, y, opacity, blend, visible). */
  fingerprint: string;
}
/**
 * `local` and `whole` say what changed in a leaf's own pixels or mask since
 * the node was built: a rectangle in the layer's pixels, or everything.
 * `leaf` is what else a styled leaf's node was built from (GPUCompositor's
 * styledLeaf), so a node whose inputs are the same is patched or moved
 * instead of rebuilt.
 */
export interface CachedNode { image: NodeImage; version: number; dirty: Rect | null; area: Rect; bytes: number; used: number; local?: Rect | null; whole?: boolean; leaf?: { key: string; styles: unknown };
  /** N2: Content fingerprint this picture was built for (empty when built with stand-ins or missing tiles). */
  fingerprint?: string;
  /** A layer's node: where the layer was when it was built, to place it as a stand-in while the layer is dragged. */
  from?: { x: number; y: number; scaleX: number; scaleY: number; rotation: number };
  /** A group node: the scene version of everything it composed when it was built (GPUCompositor's memberVersions). */
  members?: Map<number, number>;
  /** N5: Per-member snapshot for detecting pure whole-pixel rigid shifts of a cached group (styled or unstyled). */
  rigid?: { styles: unknown; members: Map<number, { fp: string; x: number; y: number; opacity: number; blend: string; visible: boolean }> };
  /** A group node: where the layers in it were when it was built, to place it as a stand-in once they have moved together. */
  places?: { ids: Int32Array; at: Float64Array };
  /** A group node that was right when drag `serial` had its layers at `matrix`: moved along by the rest of the drag. */
  carry?: { serial: number; matrix: Affine };
  /** True when this cached node only covers a cropped visible subregion (`area`), not the node's full bounds. */
  cropped?: boolean; }
/**
 * The members of group `id` (null: the document, in the view) below `path`
 * composed alone, from document (x, y): what a frame that changes a later
 * member starts from. `key` is the resolution step or the view it was made
 * for; `path` an index at each level, through the plain pass-through
 * `groups`; `members` the ids and versions of what was composed; `within`,
 * when the picture was cut to the node, the area the node must stay inside.
 * One for a group and one for the document at a time.
 */
export interface GroupPrefix { id: number | null; key: string; path: number[]; groups: number[]; members: number[]; texture: GPUTexture; x: number; y: number; within: Rect | null }
export const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
export const resolutionStep = (scale: number) => Math.min(1, 2 ** Math.ceil(Math.log2(Math.max(1e-6, scale))));
function changedTileBounds(before:Map<number,number>|undefined,width:number|undefined,height:number|undefined,fill:number|undefined,surface:TiledSurface|undefined,layer:Layer):{changed:boolean;full:boolean;bounds:Rect|null;local:Rect|null} {
  if(!surface||!before||width!==surface.width||height!==surface.height||fill!==surface.fill)return {changed:true,full:true,bounds:null,local:null};
  let changed=false,bounds:Rect|null=null,local:Rect|null=null;
  const add=(index:number)=>{changed=true;const x=index%surface.cols*TILE,y=Math.floor(index/surface.cols)*TILE,w=Math.min(TILE,surface.width-x),h=Math.min(TILE,surface.height-y);local=union(local,rect(x,y,w,h));bounds=union(bounds,boundsOf(placementOf(layer),x,y,w,h));};
  for(const [index,id] of before)if(surface.tiles.get(index)?.id!==id)add(index);
  for(const [index,tile] of surface.tiles)if(before.get(index)!==tile.id)add(index);
  return {changed,full:false,bounds,local};
}
function tileIdsOf(surface:TiledSurface):Map<number,number> {
  const ids=new Map<number,number>();
  for(const [index,tile] of surface.tiles)ids.set(index,tile.id);
  return ids;
}

/** N2: Stable object IDs for Layer['styles'] identity hashing. */
const styleObjectIds = new WeakMap<object, number>();
let nextStyleObjectId = 1;
function styleObjectId(s: unknown): number {
  if (!s || typeof s !== 'object') return 0;
  let id = styleObjectIds.get(s);
  if (id === undefined) { id = nextStyleObjectId++; styleObjectIds.set(s, id); }
  return id;
}

/** N2: Deterministic 64-bit (2x32-bit FNV-1a) field-by-field content hasher. */
class ContentHash {
  private h1 = 0x811c9dc5;
  private h2 = 0x050c5d1f;
  u32(v: number): void {
    const x = v >>> 0;
    this.h1 = Math.imul(this.h1 ^ x, 0x01000193) >>> 0;
    this.h2 = Math.imul(this.h2 ^ ((x >>> 16) | (x << 16)), 0x01000193) >>> 0;
  }
  f64(v: number): void {
    // Canonicalize -0 to 0 and quantize to integer micro-units for exact field hashing
    if (!Number.isFinite(v)) { this.u32(0x7fffffff); return; }
    const scaled = Math.round((v === 0 ? 0 : v) * 1e4);
    this.u32(scaled | 0);
    this.u32(Math.floor(scaled / 4294967296) | 0);
  }
  str(s: string | undefined): void {
    if (!s) { this.u32(0); return; }
    this.u32(s.length);
    for (let i = 0; i < s.length; i++) this.u32(s.charCodeAt(i));
  }
  surface(s: TiledSurface | undefined): void {
    if (!s) { this.u32(0); return; }
    this.u32(1); this.u32(s.width); this.u32(s.height); this.u32(s.fill);
    this.u32(s.tiles.size);
    // Order-independent XOR+sum over (tileIndex, tileId) so Map iteration order never matters.
    let x1 = 0, x2 = 0;
    for (const [index, tile] of s.tiles) {
      const m = Math.imul(index + 1, 2654435761) ^ Math.imul(tile.id + 1, 2246822519);
      x1 = (x1 ^ m) >>> 0;
      x2 = (x2 + (m >>> 0)) >>> 0;
    }
    this.u32(x1); this.u32(x2);
  }
  finish(): string {
    return `${this.h1.toString(36)}:${this.h2.toString(36)}`;
  }
}

/**
 * N2: Compute 64-bit content fingerprint of a SceneNode.
 * Kept right next to `scene()` so every field that affects the node's picture
 * is hashed, while own display-time fields (x, y, opacity, blend, visible) are omitted.
 */
function computeNodeFingerprint(
  l: Layer,
  s: TiledSurface | undefined,
  m: TiledSurface | undefined,
  adjustment: string | undefined,
  doc: DocState,
  childList: readonly Layer[],
  childNodes: readonly SceneNode[],
): string {
  const h = new ContentHash();
  h.str(l.kind);
  h.f64(l.scaleX ?? 1);
  h.f64(l.scaleY ?? 1);
  h.f64(l.rotation ?? 0);
  h.u32(l.maskEnabled ? 1 : 0);
  h.u32(styleObjectId(l.styles));
  if (usesGlobalLight(l.styles)) {
    h.f64(doc.globalLight?.angle ?? 120);
    h.f64(doc.globalLight?.altitude ?? 30);
  }
  h.str(adjustment);
  h.surface(s);
  h.surface(m);
  if (l.kind === 'group') {
    if (l.maskEnabled && m) { h.f64(l.x); h.f64(l.y); }
    h.u32(l.passThrough === false ? 0 : 1);
    h.u32(childList.length);
    for (let i = 0; i < childList.length; i++) {
      const c = childList[i]!, cn = childNodes[i]!;
      h.u32(c.visible ? 1 : 0);
      if (!c.visible || c.opacity <= 0) continue;
      h.str(cn.fingerprint);
      h.f64(c.x);
      h.f64(c.y);
      h.f64(c.opacity);
      h.str(c.blend);
      h.u32(c.clip ? 1 : 0);
    }
  }
  return h.finish();
}

/** Persistent GPU results, independent of a camera tile. Scene identities
 * propagate through ancestors; pending damage survives skipped renders. */
interface LruNode { id: number; step: number; node: CachedNode; prev: LruNode | null; next: LruNode | null }
interface ArchivedNode { id: number; step: number; fingerprint: string; node: CachedNode }
const MAX_ARCHIVE_PER_KEY = 2;
export class RenderGraph {
  private sceneNodes = new Map<number, SceneNode>();
  /** The cached nodes, per layer and then per resolution step. */
  private entries = new Map<number, Map<number, CachedNode>>();
  /** N2: Up to 2 older content-fingerprinted pictures per (id, step), evicted first before active entries. */
  private archive = new Map<string, ArchivedNode[]>();
  private archiveOrder: ArchivedNode[] = [];
  private archiveKey(id: number, step: number): string { return `${id}:${step}`; }
  /** Doubly-linked LRU list (0.5): lruHead is oldest, lruTail is most recent. */
  private lruHead: LruNode | null = null;
  private lruTail: LruNode | null = null;
  private lruMap = new WeakMap<CachedNode, LruNode>();
  /** Optional unified GPU budget provider (0.4): returns available bytes for nodes before pressure. */
  budgetProvider: (() => number) | null = null;
  /** The nodes this frame draws, which eviction spares; built only when something is evicted. */
  private pinIds: readonly number[] = [];
  private pinStep = 1;
  private pinnedSet: Set<number> | null = null;
  private isPinned(id: number, step: number): boolean { return step === this.pinStep && (this.pinnedSet ??= new Set(this.pinIds)).has(id); }
  /** Never evict the only stand-in picture of a visible layer that has no current picture at pinStep (0.2). */
  private isSoleStandIn(id: number, step: number): boolean {
    if (step === this.pinStep || !(this.pinnedSet ??= new Set(this.pinIds)).has(id)) return false;
    const steps = this.entries.get(id);
    if (!steps) return false;
    const atPin = steps.get(this.pinStep);
    if (atPin && this.current(id, atPin)) return false;
    const self = steps.get(step);
    if (!self) return false;
    if (steps.size <= 1) return true;
    let currentCount = 0;
    for (const e of steps.values()) if (this.current(id, e)) currentCount++;
    return currentCount <= 1 && this.current(id, self);
  }
  private lruAttach(id: number, step: number, node: CachedNode): void {
    const link: LruNode = { id, step, node, prev: this.lruTail, next: null };
    if (this.lruTail) this.lruTail.next = link; else this.lruHead = link;
    this.lruTail = link;
    this.lruMap.set(node, link);
  }
  private lruTouch(node: CachedNode): void {
    const link = this.lruMap.get(node);
    if (!link || link === this.lruTail) return;
    if (link.prev) link.prev.next = link.next; else this.lruHead = link.next;
    if (link.next) link.next.prev = link.prev;
    link.prev = this.lruTail; link.next = null;
    if (this.lruTail) this.lruTail.next = link; else this.lruHead = link;
    this.lruTail = link;
  }
  private lruUnlink(node: CachedNode): void {
    const link = this.lruMap.get(node);
    if (!link) return;
    if (link.prev) link.prev.next = link.next; else this.lruHead = link.next;
    if (link.next) link.next.prev = link.prev; else this.lruTail = link.prev;
    link.prev = null; link.next = null;
    this.lruMap.delete(node);
  }
  /** The node least recently used that this frame does not draw and is not a sole stand-in (O(1) amortized).
   * N2: Archived older pictures are always evicted first before any active entry. */
  private evictOneArchive(): boolean {
    const oldest = this.archiveOrder.shift();
    if (!oldest) return false;
    const key = this.archiveKey(oldest.id, oldest.step);
    const list = this.archive.get(key);
    if (list) {
      const idx = list.indexOf(oldest);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) this.archive.delete(key);
    }
    this.free(oldest.node);
    return true;
  }
  private archiveOld(id: number, step: number, node: CachedNode): boolean {
    if (!flag('contentCache') || !node.fingerprint || node.dirty) return false;
    const key = this.archiveKey(id, step);
    let list = this.archive.get(key);
    if (!list) this.archive.set(key, list = []);
    // Replace any existing archive entry with the same fingerprint.
    const dup = list.findIndex(a => a.fingerprint === node.fingerprint);
    if (dup >= 0) {
      const [removed] = list.splice(dup, 1);
      const oi = this.archiveOrder.indexOf(removed!);
      if (oi >= 0) this.archiveOrder.splice(oi, 1);
      this.free(removed!.node);
    }
    while (list.length >= MAX_ARCHIVE_PER_KEY) {
      const evicted = list.shift()!;
      const oi = this.archiveOrder.indexOf(evicted);
      if (oi >= 0) this.archiveOrder.splice(oi, 1);
      this.free(evicted.node);
    }
    const item: ArchivedNode = { id, step, fingerprint: node.fingerprint, node };
    list.push(item);
    this.archiveOrder.push(item);
    return true;
  }
  private dropArchiveForLayer(id: number): void {
    for (const [key, list] of [...this.archive]) {
      if (!key.startsWith(id + ':')) continue;
      for (const item of list) {
        const oi = this.archiveOrder.indexOf(item);
        if (oi >= 0) this.archiveOrder.splice(oi, 1);
        this.free(item.node);
      }
      this.archive.delete(key);
    }
  }
  private leastUsed(): { id: number; step: number; node: CachedNode } | undefined {
    for (let cur = this.lruHead; cur; cur = cur.next) {
      if (!this.isPinned(cur.id, cur.step) && !this.isSoleStandIn(cur.id, cur.step)) {
        return { id: cur.id, step: cur.step, node: cur.node };
      }
    }
    return undefined;
  }
  budgetBytes(): number {
    const mb = flagNumber('gpuNodeMb', 0);
    const base = mb > 0 ? mb * 1048576 : (this.budgetProvider ? this.budgetProvider() : memoryBudgetMb() * .25 * 1048576);
    return base * this.pressure;
  }
  private remove(id: number, step: number): void {
    const steps = this.entries.get(id); if (!steps) return;
    const node = steps.get(step);
    if (node) this.lruUnlink(node);
    if (steps.delete(step)) this.countStep(step, -1); if (!steps.size) this.entries.delete(id);
  }
  prefixes = new Map<'group' | 'root', GroupPrefix>();
  /**
   * Set while a frame is drawn: takes the textures the graph drops, which the
   * commands not submitted yet may still read. Two groups redrawn in one frame
   * share one prefix slot, and destroying the first one's picture there made
   * the submit fail, at every try.
   */
  retire: ((texture: GPUTexture) => void) | null = null;
  private drop(texture: GPUTexture): void { if (this.retire) this.retire(texture); else destroyTexture(texture); }
  setPrefix(slot: 'group' | 'root', p: GroupPrefix | null): void { const old = this.prefixes.get(slot); if (old && old !== p) this.drop(old.texture); if (p) { this.prefixes.set(slot, p); this.built.add(p); } else this.prefixes.delete(slot); }
  /** How many nodes are kept at each resolution step. */
  private stepCounts = new Map<number, number>();
  private countStep(step: number, by: number): void { const n = (this.stepCounts.get(step) ?? 0) + by; if (n > 0) this.stepCounts.set(step, n); else this.stepCounts.delete(step); }
  /**
   * Set by the compositor: a styled leaf's content box (as a string to
   * compare) and the largest document size of one pixel of its effects grid
   * over the given resolution steps, or null when it cannot say. With it, a
   * brush dab on a styled layer damages the dab plus the effects' spread
   * instead of the whole layer: at 4,096 layers the whole layer meant its
   * group composed again, 691 render passes a frame.
   */
  leafInfo: ((l: Layer, steps: Iterable<number>) => { sig: string; unit: number } | null) | null = null;
  private clock = 0;
  private structure: { id: number; parent: number | null }[] = [];
  private revision = 0;
  /** Layer ids touched by the most recent non-structural `scene()` bump (null after structural/full rebuild). */
  lastDirtyIds: ReadonlySet<number> | null = null;
  /** The exact `sceneRevision` that `lastDirtyIds` corresponds to. */
  lastDirtyRevision = -1;
  bytes = 0;
  /** Document area changed by the scenes seen since the last takeDamage(): 'all' after a structural change. */
  private damage: Rect | null | 'all' = 'all';
  /**
   * Set by the GPU engine's worker, whose layer objects are never written in
   * place: a changed layer arrives as a new object. There a node whose layer
   * object, surfaces and versions are the ones it was built from is reused
   * as it is (flag incrementalScene). On the main thread layers are mutated
   * in place, so identity says nothing and every node is checked in full.
   */
  stable = false;
  get sceneRevision(): number { return this.revision; }
  takeDamage(): Rect | null | 'all' { const d = this.damage; this.damage = null; return d; }
  bounds(id: number): Rect | null { return this.sceneNodes.get(id)?.bounds ?? null; }
  /** Whether a layer id is in the scene as last built. */
  has(id: number): boolean { return this.sceneNodes.has(id); }
  /** A node's scene version and bounds, as of the last scene(). */
  info(id: number): { version: number; bounds: Rect | null } | null { const n = this.sceneNodes.get(id); return n ? { version: n.version, bounds: n.bounds } : null; }
  /** Stable scenes: the document and layer list the last scene() applied, and its children index. */
  private sceneDoc: DocState | null = null;
  private sceneLayers: readonly Layer[] = [];
  private childIndex = new Map<number | null, Layer[]>();
  scene(doc: DocState, source: (l: Layer, mask?: boolean) => TiledSurface | undefined): number {
    const started = performance.now();
    const fast = this.stable && flag('incrementalScene');
    // One job asks several times (group boxes, render, measure) about the
    // same document; its layers are never edited in place, so the scene
    // applied the first time is the answer.
    if (fast && doc === this.sceneDoc && doc.layers === this.sceneLayers) return 0;
    let structure = this.structure.length !== doc.layers.length;
    if (!structure) for (let i = 0; i < doc.layers.length; i++) {
      const layer = doc.layers[i]!, prior = this.structure[i]!;
      if (layer.id !== prior.id || (layer.parent ?? null) !== prior.parent) { structure = true; break; }
    }
    if (structure) this.structure = doc.layers.map(l => ({ id: l.id, parent: l.parent ?? null }));
    // The children index: with the same ids and parents in the same order,
    // only the layers that arrived as new objects take their old one's place.
    let children = this.childIndex;
    const changedLayers: Layer[] = [];
    let incrementalOk = false;
    if (fast && !structure && this.sceneLayers.length === doc.layers.length && this.sceneDoc && this.sceneDoc.width === doc.width && this.sceneDoc.height === doc.height && this.sceneDoc.globalLight?.angle === doc.globalLight?.angle && this.sceneDoc.globalLight?.altitude === doc.globalLight?.altitude) {
      let replaced = 0;
      for (let i = 0; i < doc.layers.length && replaced <= 256; i++) {
        const l = doc.layers[i]!, before = this.sceneLayers[i]!;
        if (l === before) {
          // Even when the Layer object is identical, check if its surface tilesVersion moved.
          const old = this.sceneNodes.get(l.id);
          if (old) {
            const s = l.kind === 'group' ? undefined : source(l), m = l.maskEnabled ? source(l, true) : undefined;
            if (old.pixelsSurface !== s || old.pixelsTilesVersion !== s?.tilesVersion || old.maskSurface !== m || old.maskTilesVersion !== m?.tilesVersion) {
              changedLayers.push(l);
              replaced++;
            }
          }
          continue;
        }
        changedLayers.push(l);
        replaced++;
        if (l.parent == null) continue;
        const a = children.get(l.parent), at = a ? a.indexOf(before) : -1;
        if (at < 0) { replaced = Infinity; break; }
        a![at] = l;
      }
      if (replaced <= 256 && children.size > 0) incrementalOk = true;
      else if (replaced > 64) children = new Map();
    } else children = new Map();
    if (children.size === 0) children = childrenIndex(doc.layers);
    this.childIndex = children;
    this.sceneDoc = doc; this.sceneLayers = doc.layers;
    // 5.5: Incremental scene update — when structure is unchanged and <=256 layers
    // changed, visit ONLY the changed layers and their ancestor chains in place
    // instead of allocating a new 4,096-entry Map and visiting every layer.
    if (incrementalOk) {
      if (changedLayers.length === 0) return performance.now() - started;
      const dirtySet = new Set<number>();
      for (const l of changedLayers) {
        for (let at: number | null = l.id, d = 0; at !== null && d < 256; d++) {
          if (dirtySet.has(at)) break;
          dirtySet.add(at);
          const node = this.sceneNodes.get(at);
          at = node?.layer?.parent ?? null;
        }
      }
      // Also include any ancestor of a changed layer whose parent pointer comes from the new Layer object.
      for (const l of changedLayers) {
        for (let p = l.parent ?? null, d = 0; p !== null && d < 256; d++) {
          if (dirtySet.has(p)) break;
          dirtySet.add(p);
          p = this.sceneNodes.get(p)?.layer?.parent ?? null;
        }
      }
      const next = this.sceneNodes;
      let sceneChanged = false;
      const visited = new Set<number>();
      const seen = new Set<number>();
      const visitInc = (l: Layer): SceneNode => {
        if (visited.has(l.id)) return next.get(l.id)!;
        if (!dirtySet.has(l.id)) {
          const kept = next.get(l.id);
          if (kept) { kept.damage = null; return kept; }
        }
        if (seen.has(l.id)) throw Error('Cyclic GPU scene');
        seen.add(l.id);
        const s = l.kind === 'group' ? undefined : source(l), m = l.maskEnabled ? source(l, true) : undefined;
        const old = next.get(l.id);
        const lit = litBy(l, doc);
        const local = s?.bounds(); let bounds = local ? boundsOf(placementOf(l), local.x, local.y, local.w, local.h) : null, dirty: Rect | null = null;
        const adjustment = l.adjustment ? JSON.stringify(l.adjustment) : undefined;
        const pixelsVersionChanged = old?.pixelsSurface !== s || old?.pixelsTilesVersion !== s?.tilesVersion, maskVersionChanged = old?.maskSurface !== m || old?.maskTilesVersion !== m?.tilesVersion;
        const pixelDamage = pixelsVersionChanged ? changedTileBounds(old?.pixelsTiles, old?.pixelsWidth, old?.pixelsHeight, old?.pixelsFill, s, l) : null;
        const maskDamage = maskVersionChanged ? changedTileBounds(old?.maskTiles, old?.maskWidth, old?.maskHeight, old?.maskFill, m, l) : null;
        const pixelsChanged = pixelDamage?.changed ?? pixelsVersionChanged, maskChanged = maskDamage?.changed ?? maskVersionChanged;
        const stateChanged = !old || old.kind !== l.kind ||
          old.x !== l.x || old.y !== l.y || old.scaleX !== l.scaleX || old.scaleY !== l.scaleY || old.rotation !== l.rotation || old.opacity !== l.opacity ||
          old.blend !== l.blend || old.visible !== l.visible || old.clip !== l.clip ||
          old.passThrough !== l.passThrough || old.maskEnabled !== l.maskEnabled || old.styles !== l.styles ||
          old.adjustment !== adjustment || old.lightAngle !== lit?.angle ||
          old.lightAltitude !== lit?.altitude || old.width !== doc.width || old.height !== doc.height;
        const ownChanged = stateChanged || pixelsChanged || maskChanged;
        const tilesFull = !!(pixelDamage?.full || maskDamage?.full);
        const leaf = (pixelsChanged || maskChanged) && !tilesFull && flag('leafPatch') && l.kind !== 'group' && l.kind !== 'adjustment' && styleIsActive(l.styles) && this.leafInfo ? this.leafInfo(l, this.stepCounts.keys()) : null;
        const narrow = !!leaf && !!old && !stateChanged && old.box === leaf.sig;
        let childOffset = 0, childrenChanged = !old, childSnapshot: number[] | undefined;
        const childList = children.get(l.id) ?? [], childNodes: SceneNode[] = [];
        if (l.kind === 'adjustment') bounds = m?.bounds() ? boundsOf(placementOf(l), 0, 0, m.width, m.height) : rect(0, 0, doc.width, doc.height);
        for (const child of childList) {
          const n = visitInc(child), prior = old?.children;
          childNodes.push(n);
          if (prior?.[childOffset] !== child.id || prior?.[childOffset + 1] !== n.version) {
            childrenChanged = true;
            if (!childSnapshot) childSnapshot = prior?.slice(0, childOffset) ?? [];
          }
          if (childSnapshot) childSnapshot.push(child.id, n.version);
          childOffset += 2;
          if (child.visible && child.opacity > 0) bounds = union(bounds, n.bounds);
          dirty = union(dirty, n.damage);
        }
        if ((old?.children?.length ?? 0) !== childOffset) {
          childrenChanged = true;
          childSnapshot ??= old?.children?.slice(0, childOffset) ?? [];
        }
        if (bounds && m && !m.fill && l.kind !== 'adjustment') { const b = m.bounds(); bounds = b ? intersect(bounds, roundOut(boundsOf(placementOf(l), b.x, b.y, b.w, b.h), Math.ceil(maxScaleOf(l)) + 1)) : null; }
        if (bounds && styleIsActive(l.styles)) bounds = roundOut(bounds, styleReach(l.styles) + 3);
        const changed = ownChanged || childrenChanged;
        if (changed) {
          sceneChanged = true;
          if (stateChanged || styleIsActive(l.styles) && !narrow || tilesFull) dirty = union(dirty, union(old?.bounds ?? null, bounds));
          else {
            let own: Rect | null = null;
            if (pixelsChanged) own = union(own, pixelDamage?.bounds ?? null);
            if (maskChanged) own = union(own, maskDamage?.bounds ?? null);
            if (narrow && own) own = intersect(roundOut(own, Math.ceil(styleSpread(l.styles!) + 12 * leaf!.unit) + 2), union(old?.bounds ?? null, bounds) ?? own);
            dirty = union(dirty, own);
          }
          const tileLocal = l.kind === 'group' ? null : union(pixelsChanged ? pixelDamage?.local ?? null : null, maskChanged ? maskDamage?.local ?? null : null);
          for (const e of this.entries.get(l.id)?.values() ?? []) { e.dirty = union(e.dirty, dirty ?? e.area); if (tilesFull) e.whole = true; else if (tileLocal) e.local = union(e.local ?? null, tileLocal); }
        }
        const n = old ?? { kind: l.kind, x: l.x, y: l.y, scaleX: l.scaleX, scaleY: l.scaleY, rotation: l.rotation, opacity: l.opacity, blend: l.blend, visible: l.visible, maskEnabled: l.maskEnabled, styles: l.styles, width: doc.width, height: doc.height, version: 0, bounds: null, damage: null, fingerprint: '' };
        n.kind = l.kind; n.pixelsSurface = s; n.maskSurface = m; n.pixelsTilesVersion = s?.tilesVersion; n.maskTilesVersion = m?.tilesVersion; n.x = l.x; n.y = l.y; n.scaleX = l.scaleX; n.scaleY = l.scaleY; n.rotation = l.rotation; n.opacity = l.opacity; n.blend = l.blend;
        n.visible = l.visible; n.clip = l.clip; n.passThrough = l.passThrough; n.maskEnabled = l.maskEnabled; n.styles = l.styles;
        n.adjustment = adjustment; n.lightAngle = lit?.angle; n.lightAltitude = lit?.altitude;
        n.width = doc.width; n.height = doc.height; n.children = childSnapshot ?? old?.children;
        if (pixelsVersionChanged) { n.pixelsTiles = s ? tileIdsOf(s) : undefined; n.pixelsWidth = s?.width; n.pixelsHeight = s?.height; n.pixelsFill = s?.fill; }
        if (maskVersionChanged) { n.maskTiles = m ? tileIdsOf(m) : undefined; n.maskWidth = m?.width; n.maskHeight = m?.height; n.maskFill = m?.fill; }
        n.version = (old?.version ?? 0) + (changed ? 1 : 0); n.bounds = bounds; n.damage = dirty; n.layer = l; if (leaf) n.box = leaf.sig; else if (pixelsChanged || maskChanged) n.box = undefined;
        if (changed || !n.fingerprint) n.fingerprint = computeNodeFingerprint(l, s, m, adjustment, doc, childList, childNodes);
        next.set(l.id, n); visited.add(l.id); seen.delete(l.id); return n;
      };
      // Visit only the top-level dirty ancestors (they recurse into their dirty children).
      for (const id of dirtySet) {
        const node = next.get(id);
        const layerObj = changedLayers.find(c => c.id === id) ?? node?.layer;
        if (layerObj && layerObj.parent == null) {
          const updated = visitInc(layerObj);
          if (this.damage !== 'all') this.damage = union(this.damage, updated.damage);
        }
      }
      if (sceneChanged) {
        this.revision++;
        this.lastDirtyIds = dirtySet;
        this.lastDirtyRevision = this.revision;
      }
      return performance.now() - started;
    }
    const next = new Map<number, SceneNode>();
    let sceneChanged = structure;
    const fullDirtyIds = structure ? null : new Set<number>();
    // The chain being walked, for the cycle check: empty again after each layer.
    const seen = new Set<number>();
    const visit = (l: Layer): SceneNode => {
      const hit = next.get(l.id);if(hit)return hit;if(seen.has(l.id))throw Error('Cyclic GPU scene');seen.add(l.id);
      const s = l.kind === 'group' ? undefined : source(l), m = l.maskEnabled ? source(l,true) : undefined;
      const lit = litBy(l, doc);
      const old = this.sceneNodes.get(l.id);
      // Same layer object, same surfaces at the same versions, same light and
      // canvas: nothing this node is computed from changed. A group also needs
      // its children unchanged (ids and versions, in order).
      if (fast && old && old.layer === l && old.pixelsSurface === s && old.pixelsTilesVersion === s?.tilesVersion && old.maskSurface === m && old.maskTilesVersion === m?.tilesVersion
        && old.lightAngle === lit?.angle && old.lightAltitude === lit?.altitude && old.width === doc.width && old.height === doc.height) {
        let same = true, offset = 0;
        for (const child of children.get(l.id) ?? []) {
          const n = visit(child);
          if (old.children?.[offset] !== child.id || old.children?.[offset + 1] !== n.version) same = false;
          offset += 2;
        }
        if (same && (old.children?.length ?? 0) === offset) { old.damage = null; next.set(l.id, old); seen.delete(l.id); return old; }
      }
      const local = s?.bounds();let bounds = local ? boundsOf(placementOf(l),local.x,local.y,local.w,local.h) : null, dirty: Rect | null = null;
      const adjustment = l.adjustment ? JSON.stringify(l.adjustment) : undefined;
      const pixelsVersionChanged=old?.pixelsSurface!==s||old?.pixelsTilesVersion!==s?.tilesVersion,maskVersionChanged=old?.maskSurface!==m||old?.maskTilesVersion!==m?.tilesVersion;
      const pixelDamage=pixelsVersionChanged?changedTileBounds(old?.pixelsTiles,old?.pixelsWidth,old?.pixelsHeight,old?.pixelsFill,s,l):null;
      const maskDamage=maskVersionChanged?changedTileBounds(old?.maskTiles,old?.maskWidth,old?.maskHeight,old?.maskFill,m,l):null;
      const pixelsChanged=pixelDamage?.changed??pixelsVersionChanged,maskChanged=maskDamage?.changed??maskVersionChanged;
      const stateChanged = !old || old.kind !== l.kind ||
        old.x !== l.x || old.y !== l.y || old.scaleX !== l.scaleX || old.scaleY !== l.scaleY || old.rotation !== l.rotation || old.opacity !== l.opacity ||
        old.blend !== l.blend || old.visible !== l.visible || old.clip !== l.clip ||
        old.passThrough !== l.passThrough || old.maskEnabled !== l.maskEnabled || old.styles !== l.styles ||
        old.adjustment !== adjustment || old.lightAngle !== lit?.angle ||
        old.lightAltitude !== lit?.altitude || old.width !== doc.width || old.height !== doc.height;
      const ownChanged=stateChanged||pixelsChanged||maskChanged;
      const tilesFull=!!(pixelDamage?.full||maskDamage?.full);
      // Asked only when the leaf's pixels changed: the box is the one thing
      // of a node's frame that pixels move.
      const leaf=(pixelsChanged||maskChanged)&&!tilesFull&&flag('leafPatch')&&l.kind!=='group'&&l.kind!=='adjustment'&&styleIsActive(l.styles)&&this.leafInfo?this.leafInfo(l,this.stepCounts.keys()):null;
      const narrow=!!leaf&&!!old&&!structure&&!stateChanged&&old.box===leaf.sig;
      let childOffset = 0, childrenChanged = !old, childSnapshot: number[] | undefined;
      const childList = children.get(l.id) ?? [], childNodes: SceneNode[] = [];
      if(l.kind === 'adjustment')bounds=m?.bounds()?boundsOf(placementOf(l),0,0,m.width,m.height):rect(0,0,doc.width,doc.height);
      for(const child of childList){
        const n=visit(child), prior=old?.children;
        childNodes.push(n);
        if(prior?.[childOffset]!==child.id||prior?.[childOffset+1]!==n.version){
          childrenChanged=true;
          if(!childSnapshot)childSnapshot=prior?.slice(0,childOffset)??[];
        }
        if(childSnapshot)childSnapshot.push(child.id,n.version);
        childOffset+=2;
        if(child.visible&&child.opacity>0)bounds=union(bounds,n.bounds);
        dirty=union(dirty,n.damage);
      }
      if((old?.children?.length??0)!==childOffset){
        childrenChanged=true;
        childSnapshot??=old?.children?.slice(0,childOffset)??[];
      }
      // A mask with a transparent fill hides everything outside its tiles:
      // without this cut, a member dragged out of a masked group grew the
      // group's node over pixels nobody sees. A pixel more: bilinear mask
      // samples reach past the last tile.
      if(bounds&&m&&!m.fill&&l.kind!=='adjustment'){const b=m.bounds();bounds=b?intersect(bounds,roundOut(boundsOf(placementOf(l),b.x,b.y,b.w,b.h),Math.ceil(maxScaleOf(l))+1)):null;}
      if(bounds&&styleIsActive(l.styles))bounds=roundOut(bounds,styleReach(l.styles)+3);
      // A node's key lists its children's ids and versions, so adding,
      // removing or reordering a layer changes exactly its ancestors. Marking
      // every node changed on any structural edit rebuilt ~2400 cached nodes
      // (2.8 s at 4096 layers) for one new layer; the frame is still redrawn
      // whole (damage 'all').
      const changed=ownChanged||childrenChanged;
      if(changed){
        sceneChanged=true;
        if (fullDirtyIds && fullDirtyIds.size <= 256) fullDirtyIds.add(l.id);
        // Own edits may alter clipping, masks, opacity or style over all old
        // pixels. Descendant-only edits retain their smaller damage rectangle.
        if(structure||stateChanged||styleIsActive(l.styles)&&!narrow||tilesFull)dirty=union(dirty,union(old?.bounds??null,bounds));
        else {
          let own:Rect|null=null;
          if(pixelsChanged)own=union(own,pixelDamage?.bounds??null);
          if(maskChanged)own=union(own,maskDamage?.bounds??null);
          // The effects around the changed tiles: their spread, and a dozen
          // pixels of the coarsest effects grid for the rounding on the way
          // (the node is patched on that grid and placed bilinearly).
          if(narrow&&own)own=intersect(roundOut(own,Math.ceil(styleSpread(l.styles!)+12*leaf!.unit)+2),union(old?.bounds??null,bounds)??own);
          dirty=union(dirty,own);
        }
        const tileLocal=l.kind==='group'?null:union(pixelsChanged?pixelDamage?.local??null:null,maskChanged?maskDamage?.local??null:null);
        for(const e of this.entries.get(l.id)?.values()??[]){e.dirty=union(e.dirty,dirty??e.area);if(tilesFull)e.whole=true;else if(tileLocal)e.local=union(e.local??null,tileLocal);}
      }
      const n=old??{kind:l.kind,x:l.x,y:l.y,scaleX:l.scaleX,scaleY:l.scaleY,rotation:l.rotation,opacity:l.opacity,blend:l.blend,visible:l.visible,maskEnabled:l.maskEnabled,styles:l.styles,width:doc.width,height:doc.height,version:0,bounds:null,damage:null,fingerprint:''};
      n.kind=l.kind;n.pixelsSurface=s;n.maskSurface=m;n.pixelsTilesVersion=s?.tilesVersion;n.maskTilesVersion=m?.tilesVersion;n.x=l.x;n.y=l.y;n.scaleX=l.scaleX;n.scaleY=l.scaleY;n.rotation=l.rotation;n.opacity=l.opacity;n.blend=l.blend;
      n.visible=l.visible;n.clip=l.clip;n.passThrough=l.passThrough;n.maskEnabled=l.maskEnabled;n.styles=l.styles;
      n.adjustment=adjustment;n.lightAngle=lit?.angle;n.lightAltitude=lit?.altitude;
      n.width=doc.width;n.height=doc.height;n.children=childSnapshot??old?.children;
      if(pixelsVersionChanged){n.pixelsTiles=s?tileIdsOf(s):undefined;n.pixelsWidth=s?.width;n.pixelsHeight=s?.height;n.pixelsFill=s?.fill;}
      if(maskVersionChanged){n.maskTiles=m?tileIdsOf(m):undefined;n.maskWidth=m?.width;n.maskHeight=m?.height;n.maskFill=m?.fill;}
      n.version=(old?.version??0)+(changed?1:0);n.bounds=bounds;n.damage=dirty;n.layer=l;if(leaf)n.box=leaf.sig;else if(pixelsChanged||maskChanged)n.box=undefined;
      if(changed||!n.fingerprint)n.fingerprint=computeNodeFingerprint(l,s,m,adjustment,doc,childList,childNodes);
      next.set(l.id,n);seen.delete(l.id);return n;
    };
    for(const l of doc.layers)visit(l);this.sceneNodes=next;
    if(sceneChanged){this.revision++;this.lastDirtyIds=fullDirtyIds&&fullDirtyIds.size>0&&fullDirtyIds.size<=256?fullDirtyIds:null;this.lastDirtyRevision=this.lastDirtyIds?this.revision:-1;}
    if(structure)this.damage='all';else if(this.damage!=='all')for(const l of doc.layers)if(l.parent==null)this.damage=union(this.damage,next.get(l.id)?.damage??null);
    // This scene is the complete document, never a culled tile snapshot. A
    // node can only go missing when the layer list changed (structure), so a
    // stable scene skips walking every cached entry otherwise.
    if(!fast||structure)for(const [id,steps]of this.entries)if(!next.has(id)){for(const [step,e] of steps){this.free(e);this.countStep(step,-1);}this.entries.delete(id);this.dropArchiveForLayer(id);}
    return performance.now()-started;
  }
  /**
   * Pixels that were missing in the scene as built are there now, over `area`
   * of the document: the tiles kept their ids, so scene() sees no change. The
   * layer and every group around it get a new version, and the area is damage.
   */
  arrived(id: number, area: Rect): void {
    let dirty: Rect = area, child: SceneNode | undefined, childId = id;
    for (let at: number | null = id, depth = 0; at !== null && depth < 256; depth++) {
      const n = this.sceneNodes.get(at); if (!n) break;
      if (styleIsActive(n.styles)) dirty = union(dirty, n.bounds) ?? dirty;
      n.version++;
      n.fingerprint = n.fingerprint ? `${n.fingerprint}@${n.version}` : '';
      if (child && n.children) for (let i = 0; i < n.children.length; i += 2) if (n.children[i] === childId) n.children[i + 1] = child.version;
      n.box = undefined;
      for (const e of this.entries.get(at)?.values() ?? []) { e.dirty = union(e.dirty, dirty); e.fingerprint = ''; if (!child) e.whole = true; }
      child = n; childId = at; at = n.layer?.parent ?? null;
    }
    if (!child) return;
    if (this.damage !== 'all') this.damage = union(this.damage, dirty);
    this.revision++;
  }
  // A Set every frame, read only when a node must be evicted.
  begin(ids: readonly number[], step: number): void { this.pinIds = ids; this.pinStep = step; this.pinnedSet = null; }
  /** N2: Content fingerprint of a scene node as of the last scene(). */
  fingerprint(id: number): string { return this.sceneNodes.get(id)?.fingerprint ?? ''; }
  get(id: number, step: number): CachedNode | undefined {
    const e = this.entries.get(id)?.get(step);
    const sn = this.sceneNodes.get(id);
    if (e) {
      // N2: If the active entry is stale, check if an archived picture matches the current content fingerprint (undo/hide/show).
      if (flag('contentCache') && sn?.fingerprint && !this.current(id, e)) {
        const hit = this.restoreFromArchive(id, step, sn.fingerprint, e);
        if (hit) return hit;
      }
      e.used = ++this.clock; this.lruTouch(e);
      return e;
    }
    if (flag('contentCache') && sn?.fingerprint) {
      const hit = this.restoreFromArchive(id, step, sn.fingerprint, undefined);
      if (hit) return hit;
    }
    return undefined;
  }
  /** N2: When a cached leaf matches by content fingerprint (which excludes x,y), shift its image to the layer's current (x,y). */
  private syncShiftedLeaf(sn: SceneNode, node: CachedNode): void {
    if (sn.kind === 'group' || !node.from) return;
    const dx = sn.x - node.from.x, dy = sn.y - node.from.y;
    if (dx === 0 && dy === 0) return;
    node.image.x += dx;
    node.image.y += dy;
    node.area = rect(node.area.x + dx, node.area.y + dy, node.area.w, node.area.h);
    node.from.x = sn.x;
    node.from.y = sn.y;
  }
  private restoreFromArchive(id: number, step: number, fp: string, currentStale: CachedNode | undefined): CachedNode | undefined {
    const key = this.archiveKey(id, step);
    const list = this.archive.get(key);
    if (!list) return undefined;
    const idx = list.findIndex(a => a.fingerprint === fp);
    if (idx < 0) return undefined;
    const [restored] = list.splice(idx, 1);
    if (!list.length) this.archive.delete(key);
    const oi = this.archiveOrder.indexOf(restored!);
    if (oi >= 0) this.archiveOrder.splice(oi, 1);
    const node = restored!.node;
    if (currentStale) {
      this.remove(id, step);
      if (!this.archiveOld(id, step, currentStale)) this.free(currentStale);
    }
    const sn = this.sceneNodes.get(id)!;
    this.syncShiftedLeaf(sn, node);
    node.version = sn.version;
    node.dirty = null;
    node.local = null;
    node.whole = false;
    node.used = ++this.clock;
    let steps = this.entries.get(id);
    if (!steps) this.entries.set(id, steps = new Map());
    steps.set(step, node);
    this.lruAttach(id, step, node);
    this.countStep(step, 1);
    return node;
  }
  /** A current node of this layer at another resolution step, the closest
   * (sharper on a tie), to stand in while a draft frame skips building one. */
  nearest(id: number, step: number): CachedNode | undefined {
    let best: CachedNode | undefined, distance = Infinity;
    for (const [at, e] of this.entries.get(id) ?? []) { if (!this.current(id, e)) continue; const d = Math.abs(Math.log2(at / step)) - (at > step ? .1 : 0); if (d < distance) { distance = d; best = e; } }
    if (best) { best.used = ++this.clock; this.lruTouch(best); } return best;
  }
  current(id: number, e: CachedNode): boolean {
    const sn = this.sceneNodes.get(id);
    if (!sn) return false;
    if (e.version === sn.version && !e.dirty) return true;
    // N2: Matching content fingerprint (e.g. undo back to a prior state, hide/show, or pure leaf move) is current!
    if (flag('contentCache') && e.fingerprint && e.fingerprint === sn.fingerprint) {
      this.syncShiftedLeaf(sn, e);
      e.version = sn.version; e.dirty = null; e.local = null; e.whole = false;
      return true;
    }
    return false;
  }
  /** A drag begins: the nodes that are right now show their groups as it found them. */
  markCarried(serial: number): void {
    for (const [id, steps] of this.entries) for (const e of steps.values()) e.carry = this.current(id, e) ? { serial, matrix: [1, 0, 0, 1, 0, 0] } : undefined;
  }
  /** Nodes and prefix pictures drawn into since the last takeBuilt(). */
  private built = new Set<CachedNode | GroupPrefix>();
  /** What the frame just recorded draws into: kept only if its commands ran. */
  takeBuilt(): Set<CachedNode | GroupPrefix> { const b = this.built; this.built = new Set(); return b; }
  /**
   * Drop what a failed frame drew into. A frame that threw half way had stored
   * its new nodes, whose commands were never submitted: blank pictures that
   * passed for current ones, so whole groups went missing until the next edit.
   */
  forget(built: ReadonlySet<CachedNode | GroupPrefix>): void {
    if (!built.size) return;
    for (const [id, steps] of [...this.entries]) for (const [step, e] of [...steps]) if (built.has(e)) { this.free(e); this.remove(id, step); }
    for (const [slot, p] of [...this.prefixes]) if (built.has(p)) this.setPrefix(slot, null);
    for (const [key, list] of [...this.archive]) {
      for (let i = list.length - 1; i >= 0; i--) {
        const a = list[i]!;
        if (!built.has(a.node)) continue;
        list.splice(i, 1);
        const oi = this.archiveOrder.indexOf(a);
        if (oi >= 0) this.archiveOrder.splice(oi, 1);
        this.free(a.node);
      }
      if (!list.length) this.archive.delete(key);
    }
  }
  finish(id: number, e: CachedNode, fingerprint?: string): void {
    this.built.add(e);
    const sn = this.sceneNodes.get(id)!;
    e.version = sn.version; e.dirty = null; e.local = null; e.whole = false; e.used = ++this.clock;
    e.fingerprint = fingerprint !== undefined ? fingerprint : sn.fingerprint;
    this.lruTouch(e);
  }
  /**
   * Keep a node, or say it does not fit.
   *
   * N2: When replacing a clean fingerprinted node, archive up to 2 older ones
   * per (id, step) for instant undo/hide/show reuse. Archived entries are
   * always evicted first before any active entry.
   */
  put(id: number, step: number, image: NodeImage, area: Rect, fingerprint?: string): CachedNode | null {
    const old=this.entries.get(id)?.get(step);
    if(old){
      this.remove(id,step);
      if(!this.archiveOld(id,step,old))this.free(old);
    }
    const textures=new Set([image.body,...image.below.map(p=>p.texture),...image.above.map(p=>p.texture)]);
    const bytes=[...textures].reduce((n,t)=>n+t.width*t.height*(t.format==='rgba32float'?16:t.format==='rgba16float'?8:4),0),budget=this.budgetBytes();
    if (bytes > budget) return null;
    while(this.bytes+bytes>budget){
      if(this.evictOneArchive())continue;
      const victim=this.leastUsed();if(!victim)return null;this.free(victim.node);this.remove(victim.id,victim.step);
    }
    const sn = this.sceneNodes.get(id)!;
    const fp = fingerprint !== undefined ? fingerprint : sn.fingerprint;
    const e: CachedNode = {image,area,bytes,version:sn.version,dirty:null,used:++this.clock,fingerprint:fp};
    let steps=this.entries.get(id);if(!steps)this.entries.set(id,steps=new Map());steps.set(step,e);this.lruAttach(id,step,e);this.countStep(step,1);this.bytes+=bytes;this.built.add(e);return e;
  }
  /**
   * Drop a node without destroying its textures, for a caller that still reads
   * them in the command buffer it is building (a checkpoint rebuild copies the
   * old node into the new one before this frame is submitted).
   */
  detach(id: number, step: number): CachedNode | undefined {
    const e = this.entries.get(id)?.get(step); if (!e) return undefined;
    this.remove(id, step); this.bytes -= e.bytes; return e;
  }
  /** Evict archived and unpinned LRU entries to free at least `needBytes`. Returns bytes freed. */
  evict(needBytes: number): number {
    let freed = 0;
    while (freed < needBytes) {
      const before = this.bytes;
      if (this.evictOneArchive()) {
        freed += Math.max(0, before - this.bytes);
        continue;
      }
      const victim = this.leastUsed();
      if (!victim) break;
      const b = victim.node.bytes;
      this.free(victim.node);
      this.remove(victim.id, victim.step);
      freed += b;
    }
    return freed;
  }
  /** Evict unpinned nodes down to a fraction of the budget after a GPU memory error. */
  squeeze(fraction: number): void {
    const budget = this.budgetBytes() * Math.max(.1, fraction);
    while (this.bytes > budget) {
      if (this.evictOneArchive()) continue;
      const victim = this.leastUsed();
      if (!victim) break;
      this.free(victim.node); this.remove(victim.id, victim.step);
    }
  }
  /** How much of the node budget the next frames may use (1 until a GPU memory error). */
  pressure = 1;
  private free(e: CachedNode): void { for(const t of new Set([e.image.body,...e.image.below.map(p=>p.texture),...e.image.above.map(p=>p.texture)]))this.drop(t);this.bytes-=e.bytes; }
  clear(): void { for(const steps of this.entries.values())for(const e of steps.values())this.free(e);this.entries.clear();for(const item of this.archiveOrder)this.free(item.node);this.archive.clear();this.archiveOrder=[];this.lruHead=null;this.lruTail=null;this.setPrefix('group',null);this.setPrefix('root',null);this.stepCounts.clear();this.sceneNodes.clear();this.structure=[];this.revision++;this.pinIds=[];this.pinnedSet=null;this.sceneDoc=null;this.sceneLayers=[];this.childIndex=new Map();this.damage='all'; }
}
