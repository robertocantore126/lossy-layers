import { flag, flagNumber } from '../core/flags';
import { memoryBudgetMb } from '../core/budget';
import { intersect, rect, roundOut, union, type Rect } from '../core/rect';
import { styleIsActive } from '../effects/style';
import { styleReach } from '../effects/render';
import type { DocState, Layer } from '../core/types';
import type { TiledSurface } from '../core/tiles/surface';
import type { GpuPlane } from './styleEffects';
import { destroyTexture } from './resources';
import { TILE } from '../core/tiles/surface';
import { boundsOf, maxScaleOf, placementOf } from '../core/transform';

/** `scale` per axis: `scaleY`, when given, differs (a layer stretched by a free transform). */
export interface NodeImage { body: GPUTexture; below: GpuPlane[]; above: GpuPlane[]; x: number; y: number; scale: number; scaleY?: number }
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
}
export interface CachedNode { image: NodeImage; version: number; dirty: Rect | null; area: Rect; bytes: number; used: number }
export const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
export const resolutionStep = (scale: number) => Math.min(1, 2 ** Math.ceil(Math.log2(Math.max(1e-6, scale))));
function changedTileBounds(before:Map<number,number>|undefined,width:number|undefined,height:number|undefined,fill:number|undefined,surface:TiledSurface|undefined,layer:Layer):{changed:boolean;full:boolean;bounds:Rect|null} {
  if(!surface||!before||width!==surface.width||height!==surface.height||fill!==surface.fill)return {changed:true,full:true,bounds:null};
  let changed=false,bounds:Rect|null=null;
  const add=(index:number)=>{changed=true;const x=index%surface.cols*TILE,y=Math.floor(index/surface.cols)*TILE;bounds=union(bounds,boundsOf(placementOf(layer),x,y,Math.min(TILE,surface.width-x),Math.min(TILE,surface.height-y)));};
  for(const [index,id] of before)if(surface.tiles.get(index)?.id!==id)add(index);
  for(const [index,tile] of surface.tiles)if(before.get(index)!==tile.id)add(index);
  return {changed,full:false,bounds};
}
function tileIdsOf(surface:TiledSurface):Map<number,number> {
  const ids=new Map<number,number>();
  for(const [index,tile] of surface.tiles)ids.set(index,tile.id);
  return ids;
}

/** Persistent GPU results, independent of a camera tile. Scene identities
 * propagate through ancestors; pending damage survives skipped renders. */
export class RenderGraph {
  private sceneNodes = new Map<number, SceneNode>();
  /** The cached nodes, per layer and then per resolution step. */
  private entries = new Map<number, Map<number, CachedNode>>();
  /** The nodes this frame draws, which eviction spares; built only when something is evicted. */
  private pinIds: readonly number[] = [];
  private pinStep = 1;
  private pinnedSet: Set<number> | null = null;
  private isPinned(id: number, step: number): boolean { return step === this.pinStep && (this.pinnedSet ??= new Set(this.pinIds)).has(id); }
  /** The node least recently used that this frame does not draw. */
  private leastUsed(): { id: number; step: number; node: CachedNode } | undefined {
    let out: { id: number; step: number; node: CachedNode } | undefined;
    for (const [id, steps] of this.entries) for (const [step, node] of steps) if (!this.isPinned(id, step) && (!out || node.used < out.node.used)) out = { id, step, node };
    return out;
  }
  private remove(id: number, step: number): void {
    const steps = this.entries.get(id); if (!steps) return;
    steps.delete(step); if (!steps.size) this.entries.delete(id);
  }
  private clock = 0;
  private structure: { id: number; parent: number | null }[] = [];
  private revision = 0;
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
  private childIndex = new Map<number, Layer[]>();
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
    if (fast && !structure && this.sceneLayers.length === doc.layers.length) {
      let replaced = 0;
      for (let i = 0; i < doc.layers.length && replaced <= 64; i++) {
        const l = doc.layers[i]!, before = this.sceneLayers[i]!;
        if (l === before) continue;
        replaced++;
        if (l.parent == null) continue;
        const a = children.get(l.parent), at = a ? a.indexOf(before) : -1;
        if (at < 0) { replaced = Infinity; break; }
        a![at] = l;
      }
      if (replaced > 64) children = new Map();
    } else children = new Map();
    if (children.size === 0) for(const l of doc.layers)if(l.parent!=null){let a=children.get(l.parent);if(!a)children.set(l.parent,a=[]);a.push(l);}
    this.childIndex = children;
    this.sceneDoc = doc; this.sceneLayers = doc.layers;
    const next = new Map<number, SceneNode>();
    let sceneChanged = structure;
    const light = doc.globalLight;
    // The chain being walked, for the cycle check: empty again after each layer.
    const seen = new Set<number>();
    const visit = (l: Layer): SceneNode => {
      const hit = next.get(l.id);if(hit)return hit;if(seen.has(l.id))throw Error('Cyclic GPU scene');seen.add(l.id);
      const s = l.kind === 'group' ? undefined : source(l), m = l.maskEnabled ? source(l,true) : undefined;
      const old = this.sceneNodes.get(l.id);
      // Same layer object, same surfaces at the same versions, same light and
      // canvas: nothing this node is computed from changed. A group also needs
      // its children unchanged (ids and versions, in order).
      if (fast && old && old.layer === l && old.pixelsSurface === s && old.pixelsTilesVersion === s?.tilesVersion && old.maskSurface === m && old.maskTilesVersion === m?.tilesVersion
        && old.lightAngle === light?.angle && old.lightAltitude === light?.altitude && old.width === doc.width && old.height === doc.height) {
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
        old.adjustment !== adjustment || old.lightAngle !== doc.globalLight?.angle ||
        old.lightAltitude !== doc.globalLight?.altitude || old.width !== doc.width || old.height !== doc.height;
      const ownChanged=stateChanged||pixelsChanged||maskChanged;
      let childOffset = 0, childrenChanged = !old, childSnapshot: number[] | undefined;
      if(l.kind === 'adjustment')bounds=m?.bounds()?boundsOf(placementOf(l),0,0,m.width,m.height):rect(0,0,doc.width,doc.height);
      for(const child of children.get(l.id)??[]){
        const n=visit(child), prior=old?.children;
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
        // Own edits may alter clipping, masks, opacity or style over all old
        // pixels. Descendant-only edits retain their smaller damage rectangle.
        if(structure||stateChanged||styleIsActive(l.styles)||pixelDamage?.full||maskDamage?.full)dirty=union(dirty,union(old?.bounds??null,bounds));
        else {
          if(pixelsChanged)dirty=union(dirty,pixelDamage?.bounds??null);
          if(maskChanged)dirty=union(dirty,maskDamage?.bounds??null);
        }
        for(const e of this.entries.get(l.id)?.values()??[])e.dirty=union(e.dirty,dirty??e.area);
      }
      const n=old??{kind:l.kind,x:l.x,y:l.y,scaleX:l.scaleX,scaleY:l.scaleY,rotation:l.rotation,opacity:l.opacity,blend:l.blend,visible:l.visible,maskEnabled:l.maskEnabled,styles:l.styles,width:doc.width,height:doc.height,version:0,bounds:null,damage:null};
      n.kind=l.kind;n.pixelsSurface=s;n.maskSurface=m;n.pixelsTilesVersion=s?.tilesVersion;n.maskTilesVersion=m?.tilesVersion;n.x=l.x;n.y=l.y;n.scaleX=l.scaleX;n.scaleY=l.scaleY;n.rotation=l.rotation;n.opacity=l.opacity;n.blend=l.blend;
      n.visible=l.visible;n.clip=l.clip;n.passThrough=l.passThrough;n.maskEnabled=l.maskEnabled;n.styles=l.styles;
      n.adjustment=adjustment;n.lightAngle=doc.globalLight?.angle;n.lightAltitude=doc.globalLight?.altitude;
      n.width=doc.width;n.height=doc.height;n.children=childSnapshot??old?.children;
      if(pixelsVersionChanged){n.pixelsTiles=s?tileIdsOf(s):undefined;n.pixelsWidth=s?.width;n.pixelsHeight=s?.height;n.pixelsFill=s?.fill;}
      if(maskVersionChanged){n.maskTiles=m?tileIdsOf(m):undefined;n.maskWidth=m?.width;n.maskHeight=m?.height;n.maskFill=m?.fill;}
      n.version=(old?.version??0)+(changed?1:0);n.bounds=bounds;n.damage=dirty;n.layer=l;
      next.set(l.id,n);seen.delete(l.id);return n;
    };
    for(const l of doc.layers)visit(l);this.sceneNodes=next;
    if(sceneChanged)this.revision++;
    if(structure)this.damage='all';else if(this.damage!=='all')for(const l of doc.layers)if(l.parent==null)this.damage=union(this.damage,next.get(l.id)?.damage??null);
    // This scene is the complete document, never a culled tile snapshot. A
    // node can only go missing when the layer list changed (structure), so a
    // stable scene skips walking every cached entry otherwise.
    if(!fast||structure)for(const [id,steps]of this.entries)if(!next.has(id)){for(const e of steps.values())this.free(e);this.entries.delete(id);}
    return performance.now()-started;
  }
  // A Set every frame, read only when a node must be evicted.
  begin(ids: readonly number[], step: number): void { this.pinIds = ids; this.pinStep = step; this.pinnedSet = null; }
  get(id: number, step: number): CachedNode | undefined { const e=this.entries.get(id)?.get(step);if(e)e.used=++this.clock;return e; }
  /** A current node of this layer at another resolution step, the closest
   * (sharper on a tie), to stand in while a draft frame skips building one. */
  nearest(id: number, step: number): CachedNode | undefined {
    let best: CachedNode | undefined, distance = Infinity;
    for (const [at, e] of this.entries.get(id) ?? []) { if (!this.current(id, e)) continue; const d = Math.abs(Math.log2(at / step)) - (at > step ? .1 : 0); if (d < distance) { distance = d; best = e; } }
    if (best) best.used = ++this.clock; return best;
  }
  current(id: number, e: CachedNode): boolean { return e.version===this.sceneNodes.get(id)?.version&&!e.dirty; }
  finish(id: number, e: CachedNode): void { e.version=this.sceneNodes.get(id)!.version;e.dirty=null;e.used=++this.clock; }
  /**
   * Keep a node, or say it does not fit.
   *
   * It used to throw when the visible nodes could not be made to fit, which
   * failed the whole frame and turned the engine off. A node that cannot be
   * held is not a broken GPU: nothing is stored, the textures stay the
   * caller's (it draws them once and releases them), and the frame is exact.
   */
  put(id: number, step: number, image: NodeImage, area: Rect): CachedNode | null {
    const old=this.entries.get(id)?.get(step);if(old){this.free(old);this.remove(id,step);}
    const textures=new Set([image.body,...image.below.map(p=>p.texture),...image.above.map(p=>p.texture)]);
    const bytes=[...textures].reduce((n,t)=>n+t.width*t.height*(t.format==='rgba32float'?16:t.format==='rgba16float'?8:4),0),mb=flagNumber('gpuNodeMb',0),budget=(mb>0?mb:memoryBudgetMb()*.25)*1048576*this.pressure;
    if (bytes > budget) return null;
    while(this.bytes+bytes>budget){const victim=this.leastUsed();if(!victim)return null;this.free(victim.node);this.remove(victim.id,victim.step);}
    const e={image,area,bytes,version:this.sceneNodes.get(id)!.version,dirty:null,used:++this.clock};let steps=this.entries.get(id);if(!steps)this.entries.set(id,steps=new Map());steps.set(step,e);this.bytes+=bytes;return e;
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
  /** Evict unpinned nodes down to a fraction of the budget after a GPU memory error. */
  squeeze(fraction: number): void {
    const mb = flagNumber('gpuNodeMb', 0), budget = (mb > 0 ? mb : memoryBudgetMb() * .25) * 1048576 * this.pressure * Math.max(.1, fraction);
    while (this.bytes > budget) {
      const victim = this.leastUsed();
      if (!victim) break;
      this.free(victim.node); this.remove(victim.id, victim.step);
    }
  }
  /** How much of the node budget the next frames may use (1 until a GPU memory error). */
  pressure = 1;
  private free(e: CachedNode): void { for(const t of new Set([e.image.body,...e.image.below.map(p=>p.texture),...e.image.above.map(p=>p.texture)]))destroyTexture(t);this.bytes-=e.bytes; }
  clear(): void { for(const steps of this.entries.values())for(const e of steps.values())this.free(e);this.entries.clear();this.sceneNodes.clear();this.structure=[];this.revision++;this.pinIds=[];this.pinnedSet=null;this.sceneDoc=null;this.sceneLayers=[];this.childIndex=new Map();this.damage='all'; }
}
