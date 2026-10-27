import { flagNumber } from '../core/flags';
import { memoryBudgetMb } from '../core/budget';
import { intersect, rect, roundOut, union, type Rect } from '../core/rect';
import { styleIsActive } from '../effects/style';
import { styleReach } from '../effects/render';
import type { DocState, Layer } from '../core/types';
import type { TiledSurface } from '../core/tiles/surface';
import type { GpuPlane } from './styleEffects';
import { destroyTexture } from './resources';

export interface NodeImage { body: GPUTexture; below: GpuPlane[]; above: GpuPlane[]; x: number; y: number; scale: number }
interface SceneNode { key: unknown[]; version: number; bounds: Rect | null }
export interface CachedNode { image: NodeImage; version: number; dirty: Rect | null; area: Rect; bytes: number; used: number }
const same = (a: unknown[] | undefined, b: unknown[]) => !!a && a.length === b.length && a.every((v, i) => v === b[i]);
export const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
export const resolutionStep = (scale: number) => Math.min(1, 2 ** Math.ceil(Math.log2(Math.max(1e-6, scale))));

/** Persistent GPU results, independent of a camera tile. Scene identities
 * propagate through ancestors; pending damage survives skipped renders. */
export class RenderGraph {
  private sceneNodes = new Map<number, SceneNode>();
  private entries = new Map<string, CachedNode>();
  private pinned = new Set<string>();
  private clock = 0;
  private sequence = '';
  bytes = 0;
  /** Document area changed by the scenes seen since the last takeDamage(): 'all' after a structural change. */
  private damage: Rect | null | 'all' = 'all';
  takeDamage(): Rect | null | 'all' { const d = this.damage; this.damage = null; return d; }
  private id(id: number, step: number): string { return `${id}:${step}`; }
  bounds(id: number): Rect | null { return this.sceneNodes.get(id)?.bounds ?? null; }
  /** A node's scene version and bounds, as of the last scene(). */
  info(id: number): { version: number; bounds: Rect | null } | null { const n = this.sceneNodes.get(id); return n ? { version: n.version, bounds: n.bounds } : null; }
  scene(doc: DocState, source: (l: Layer, mask?: boolean) => TiledSurface | undefined): void {
    const children = new Map<number, Layer[]>();for(const l of doc.layers)if(l.parent!=null){let a=children.get(l.parent);if(!a)children.set(l.parent,a=[]);a.push(l);}
    const sequence = doc.layers.map(l=>`${l.id}/${l.parent ?? ''}`).join(','), structure = this.sequence !== sequence;
    const next = new Map<number, SceneNode>(), damage = new Map<number, Rect | null>();
    const visit = (l: Layer, seen = new Set<number>()): SceneNode => {
      const hit = next.get(l.id);if(hit)return hit;if(seen.has(l.id))throw Error('Cyclic GPU scene');seen.add(l.id);
      const s = l.kind === 'group' ? undefined : source(l), m = l.maskEnabled ? source(l,true) : undefined;
      const local = s?.bounds();let bounds = local ? rect(l.x+local.x*l.scale,l.y+local.y*l.scale,local.w*l.scale,local.h*l.scale) : null, dirty: Rect | null = null;
      const key: unknown[] = [l.kind,s?.sceneIdentity(),m?.sceneIdentity(),l.x,l.y,l.scale,l.opacity,l.blend,l.visible,l.clip,l.passThrough,l.maskEnabled,l.styles,JSON.stringify(l.adjustment),doc.globalLight?.angle,doc.globalLight?.altitude,doc.width,doc.height];
      if(l.kind === 'adjustment')bounds=m?.bounds()?rect(l.x,l.y,m.width*l.scale,m.height*l.scale):rect(0,0,doc.width,doc.height);
      for(const child of children.get(l.id)??[]){const n=visit(child,seen);key.push(child.id,n.version);if(child.visible&&child.opacity>0)bounds=union(bounds,n.bounds);dirty=union(dirty,damage.get(child.id)??null);}
      // A mask with a transparent fill hides everything outside its tiles:
      // without this cut, a member dragged out of a masked group grew the
      // group's node over pixels nobody sees. A pixel more: bilinear mask
      // samples reach past the last tile.
      if(bounds&&m&&!m.fill&&l.kind!=='adjustment'){const b=m.bounds();bounds=b?intersect(bounds,roundOut(rect(l.x+b.x*l.scale,l.y+b.y*l.scale,b.w*l.scale,b.h*l.scale),Math.ceil(l.scale)+1)):null;}
      if(bounds&&styleIsActive(l.styles))bounds=roundOut(bounds,styleReach(l.styles)+3);
      // A node's key lists its children's ids and versions, so adding,
      // removing or reordering a layer changes exactly its ancestors. Marking
      // every node changed on any structural edit rebuilt ~2400 cached nodes
      // (2.8 s at 4096 layers) for one new layer; the frame is still redrawn
      // whole (damage 'all').
      const old=this.sceneNodes.get(l.id), changed=!same(old?.key,key);
      if(changed){
        // Own edits may alter clipping, masks, opacity or style over all old
        // pixels. Descendant-only edits retain their smaller damage rectangle.
        const ownCount=18,ownChanged=!old||!same(old.key.slice(0,ownCount),key.slice(0,ownCount));
        if(structure||ownChanged||styleIsActive(l.styles))dirty=union(dirty,union(old?.bounds??null,bounds));
        for(const [id,e]of this.entries)if(id.startsWith(l.id+':'))e.dirty=union(e.dirty,dirty??e.area);
      }
      const n={key,version:(old?.version??0)+(changed?1:0),bounds};next.set(l.id,n);damage.set(l.id,dirty);seen.delete(l.id);return n;
    };
    for(const l of doc.layers)visit(l);this.sceneNodes=next;this.sequence=sequence;
    if(structure)this.damage='all';else if(this.damage!=='all')for(const l of doc.layers)if(l.parent==null)this.damage=union(this.damage,damage.get(l.id)??null);
    // This scene is the complete document, never a culled tile snapshot.
    for(const [id,e]of this.entries)if(!next.has(Number(id.split(':')[0]))){this.free(e);this.entries.delete(id);}
  }
  begin(ids: readonly number[], step: number): void { this.pinned = new Set(ids.map(id=>this.id(id,step))); }
  get(id: number, step: number): CachedNode | undefined { const e=this.entries.get(this.id(id,step));if(e)e.used=++this.clock;return e; }
  /** A current node of this layer at another resolution step, the closest
   * (sharper on a tie), to stand in while a draft frame skips building one. */
  nearest(id: number, step: number): CachedNode | undefined {
    let best: CachedNode | undefined, distance = Infinity;
    for (const [key, e] of this.entries) { const [owner, at] = key.split(':'); if (Number(owner) !== id || !this.current(id, e)) continue; const d = Math.abs(Math.log2(Number(at) / step)) - (Number(at) > step ? .1 : 0); if (d < distance) { distance = d; best = e; } }
    if (best) best.used = ++this.clock; return best;
  }
  current(id: number, e: CachedNode): boolean { return e.version===this.sceneNodes.get(id)?.version&&!e.dirty; }
  finish(id: number, e: CachedNode): void { e.version=this.sceneNodes.get(id)!.version;e.dirty=null;e.used=++this.clock; }
  put(id: number, step: number, image: NodeImage, area: Rect): CachedNode {
    const key=this.id(id,step),old=this.entries.get(key);if(old){this.free(old);this.entries.delete(key);}
    const textures=new Set([image.body,...image.below.map(p=>p.texture),...image.above.map(p=>p.texture)]);
    const bytes=[...textures].reduce((n,t)=>n+t.width*t.height*(t.format==='rgba32float'?16:t.format==='rgba16float'?8:4),0),mb=flagNumber('gpuNodeMb',0),budget=(mb>0?mb:memoryBudgetMb()*.25)*1048576;
    while(this.bytes+bytes>budget){let victim:[string,CachedNode]|undefined;for(const item of this.entries)if(!this.pinned.has(item[0])&&(!victim||item[1].used<victim[1].used))victim=item;if(!victim){for(const t of textures)destroyTexture(t);throw Error('Visible GPU graph nodes exceed gpuNodeMb budget');}this.free(victim[1]);this.entries.delete(victim[0]);}
    const e={image,area,bytes,version:this.sceneNodes.get(id)!.version,dirty:null,used:++this.clock};this.entries.set(key,e);this.bytes+=bytes;return e;
  }
  private free(e: CachedNode): void { for(const t of new Set([e.image.body,...e.image.below.map(p=>p.texture),...e.image.above.map(p=>p.texture)]))destroyTexture(t);this.bytes-=e.bytes; }
  clear(): void { for(const e of this.entries.values())this.free(e);this.entries.clear();this.sceneNodes.clear();this.sequence='';this.pinned.clear();this.damage='all'; }
}
