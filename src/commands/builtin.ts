import { axisAligned, flippedPlacement, layerToDoc, placementOf, scaleXOf, scaleYOf } from '../core/transform';
import { prepareLayers, snapshotLayer } from '../core/tiles/layer';
import { turnLayers } from '../core/turn';
import { attachSurface } from '../core/tiles/layer';
import { flag, saveFlags, storedFlags } from '../core/flags';
import { copyCanvas, ctx2d, newCanvas } from '../core/canvas';
import { descendantsOf, isLocked, isShown, shadingBaseOf } from '../core/layerTree';
import { maskFromRect, type SelectionSnapshot } from '../core/selection';
import { featherSurface, flipSurface, reshapeSurface } from '../core/selectionTiles';
import { eraseTiles, fillTiles, flipTiles } from '../core/tiles/ops';
import { canDefer, deferFlip } from '../core/tiles/defer';
import { maskTile, selectionArea } from '../filters/tiled';
import type { DocState, Layer } from '../core/types';
import type { Store } from '../core/store';
import type { LayerStyle } from '../effects/style';
import { styleIsActive } from '../effects/style';
import { styleBandExact } from '../effects/render';
import type { Filter } from '../filters/types';
import { blobToCanvas, type Clip } from './clipboard';
import { alphaBounds, eraseSurface, fillSurface, flipped, reshapeMask, selectedLayerRegion, selectedRegion, type Region } from './pixels';
import { lastFilter } from '../filters/last';
import { LAYER_STYLE_COMMANDS } from './layerStyle';
import { IMAGE_GEOMETRY_COMMANDS, mapMarks } from './imageGeometry';
import { registerCommand } from './registry';
import type { Command, CommandContext } from './types';

/*
 * The everyday commands, with PhotoCraft's ids and Photoshop's shortcuts.
 *
 * Where Chrome keeps a shortcut for itself (Ctrl+Shift+N opens a private
 * window and no page can stop it) the Photoshop alternative is used instead,
 * so every shortcut listed in a menu is one that actually reaches the app.
 */

const hasLayer = (c: CommandContext): boolean => c.store.activeLayer() !== null;
const hasSelection = (c: CommandContext): boolean => !c.store.selection.empty;
const TILED_SELECTION_LATER = 'This is not available yet for selections on documents above 16384 px.';

/**
 * The selection before the last Deselect, with the document it was measured
 * against.
 *
 * A mask is document-space pixels, so taking it back after a crop, a resize or
 * another file was opened would lay a picture of the old frame over the new
 * one. `Selection.restore` adopts the canvas as it is, which is right for an
 * undo and wrong across documents, so the frame is kept beside it.
 */
let lastSelection: { mask: SelectionSnapshot; doc: number; width: number; height: number } | null = null;

/**
 * Which document object this is, without keeping it alive: the map holds its
 * keys weakly, so a closed document can still be collected while the kept
 * selection remembers where it came from. The kept selection used to hold the
 * document itself and so kept every layer, tile and canvas of a closed file
 * reachable for the rest of the session.
 */
const docIds = new WeakMap<DocState, number>();
let docSerial = 0;
function docId(doc: DocState): number {
  let id = docIds.get(doc);
  if (id === undefined) { id = ++docSerial; docIds.set(doc, id); }
  return id;
}

/** The kept selection, when it still belongs to the document on screen. */
function reselectable(store: Store): SelectionSnapshot | null {
  const kept = lastSelection;
  if (!kept || kept.doc !== docId(store.doc) || kept.width !== store.doc.width || kept.height !== store.doc.height) return null;
  return kept.mask;
}

/**
 * Merges, Flatten and Copy Merged compose through the store's service
 * compositor. They are rare, and nothing they draw may depend on what a previous
 * one left behind: the compositor keys every frame on the document it is given,
 * so a shared instance gives the same picture and keeps the caches that made it.
 */
const compose = (s: Store, doc: DocState): HTMLCanvasElement =>
  flag('bandCompose') ? s.serviceCompositor.compositeBanded(doc) : s.serviceCompositor.composite(doc, null);

function done(c: CommandContext, text?: string): void {
  c.store.emit();
  c.refreshChrome();
  c.refresh(false);
  if (text) c.status(text);
  // A command that found nothing to change (Bring to Front on the front layer)
  // leaves no undo step. A tiled selection edit lands later, so it is waited for.
  void c.store.selectionEdits.then(() => c.history.abandonIfUnchanged());
}

// ----------------------------------------------------------------- clipboard

/** Exported for scripts/layer-tiles-regression.html. */
export async function copyRegion(c: CommandContext, merged: boolean): Promise<Region | null> {
  const s = c.store, l = s.activeLayer();
  if (!merged && (!l || l.kind === 'adjustment')) return null;
  const big = (side: { width: number; height: number } | undefined): boolean => !!side && Math.max(side.width, side.height) > 16384;
  if (merged && (s.selection.tiled || big(s.doc) || big(l?.surface) || (flag('tileCopyMerged') && !s.selection.empty))) return tiledCopyMerged(c);
  const canFastTiled = !!l?.surface && axisAligned(placementOf(l)) && scaleXOf(l) === 1 && scaleYOf(l) === 1 && Number.isInteger(l.x) && Number.isInteger(l.y);
  if (big(s.doc) || big(l?.surface) || (s.selection.tiled && canFastTiled)) {
    return tiledCopy(c, l!);
  }
  if (!merged) {
    if (flag('tiles') && (l!.surface || l!.maskSurface)) await prepareLayers([l!]);
    let selMask: HTMLCanvasElement | null | undefined;
    if (s.selection.tiled) {
      const st = await s.selection.ready();
      if (st) { await st.ready(); selMask = st.materialize(); }
      else selMask = null;
    }
    return selectedLayerRegion(s, l!, selMask);
  }
  if (flag('tiles')) await prepareLayers(s.doc.layers);
  return selectedRegion(s, copyCanvas(compose(s, { ...s.doc, matte: 'rgba(0,0,0,0)' })));
}

/** Copy Merged reads only the selected document region, never a full layer. */
async function tiledCopyMerged(c: CommandContext): Promise<Region | null> {
  const s = c.store, doc = s.doc, revision = s.revision(), selectionVersion = s.selection.version;
  const mask = s.selection.tiled ? await s.selection.ready() : s.selection.mask;
  if (!mask) { c.status('Select the part to copy: this document is too large to copy whole.'); return null; }
  const selection = { mask, layer: { x: 0, y: 0, scaleX: 1, scaleY: 1 }, doc };
  const area = selectionArea(selection, doc.width, doc.height);
  if (!area) return null;
  if (Math.max(area.w, area.h) > 16384) { c.status('The selection is larger than 16384 px, too large to copy.'); return null; }
  // A crop of a layer renders its styles exactly except Skia's dithered gradients (styleBandExact).
  if (doc.layers.some(layer => layer.surface && Math.max(layer.surface.width, layer.surface.height) > 16384 && styleIsActive(layer.styles) && !styleBandExact(layer.styles!))) {
    c.status('Copy Merged with gradient layer styles is not available yet above 16384 px.'); return null;
  }
  const pixels = await c.store.serviceCompositor.compositeBandAsync({ ...doc, matte: 'rgba(0,0,0,0)' }, area, newCanvas(area.w, area.h));
  const m = newCanvas(area.w, area.h), mc = ctx2d(m);
  for (let y = 0; y < area.h; y += 256) for (let x = 0; x < area.w; x += 256)
    mc.drawImage(await maskTile(selection, area.x + x, area.y + y, Math.min(256, area.w - x), Math.min(256, area.h - y)), x, y);
  const p = ctx2d(pixels); p.globalCompositeOperation = 'destination-in'; p.drawImage(m, 0, 0);
  if (s.doc !== doc || s.revision() !== revision || s.selection.version !== selectionVersion) return null;
  const b = alphaBounds(pixels); if (!b) return null;
  const out = newCanvas(b.width, b.height); ctx2d(out).drawImage(pixels, -b.x, -b.y);
  return { canvas: out, x: area.x + b.x, y: area.y + b.y };
}

/**
 * Copy from a layer or document no canvas can hold: only the selected box is
 * read, from the tiles, with the layer mask and the selection applied as the
 * one-canvas copy applies them. The box itself still has to fit a canvas.
 */
async function tiledCopy(c: CommandContext, l: Layer): Promise<Region | null> {
  const s = c.store, doc = s.doc, surface = l.surface;
  if (!surface) { c.status('Copying from this layer is not available yet above 16384 px.'); return null; }
  const sel = s.selection.tiled ? await s.selection.ready() : s.selection.mask;
  if (!sel) { c.status('Select the part to copy: this layer is too large to copy whole.'); return null; }
  if (!axisAligned(placementOf(l)) || scaleXOf(l) !== 1 || scaleYOf(l) !== 1 || !Number.isInteger(l.x) || !Number.isInteger(l.y)) { c.status('Copying from a scaled layer this large is not available yet.'); return null; }
  const selection = { mask: sel, layer: l, doc };
  const area = selectionArea(selection, surface.width, surface.height);
  if (!area) return null;
  if (Math.max(area.w, area.h) > 16384) { c.status('The selection is larger than 16384 px, too large to copy.'); return null; }
  await surface.ready(area);
  const pixels = surface.materialize(area), p = ctx2d(pixels);
  if (l.maskSurface && l.maskEnabled) {
    await l.maskSurface.ready(area);
    p.globalCompositeOperation = 'destination-in';
    p.drawImage(l.maskSurface.materialize(area), 0, 0);
  }
  const m = newCanvas(area.w, area.h), mc = ctx2d(m);
  for (let y = 0; y < area.h; y += 256) for (let x = 0; x < area.w; x += 256)
    mc.drawImage(await maskTile(selection, area.x + x, area.y + y, Math.min(256, area.w - x), Math.min(256, area.h - y)), x, y);
  p.globalCompositeOperation = 'destination-in';
  p.drawImage(m, 0, 0);
  const b = alphaBounds(pixels);
  if (!b) return null;
  const out = newCanvas(b.width, b.height);
  ctx2d(out).drawImage(pixels, -b.x, -b.y);
  return { canvas: out, x: l.x + area.x + b.x, y: l.y + area.y + b.y };
}

/** After waiting for pixels: whether the command would still act on the same layers of the same document. */
function sameTargets(c: CommandContext, doc: DocState, targets: readonly Layer[], blocker: () => string | null): boolean {
  const now = c.store.layerTargets();
  if (c.store.doc === doc && now.length === targets.length && now.every((l, i) => l === targets[i]) && !blocker()) return true;
  c.status('The layers changed before they were merged: nothing was done.');
  return false;
}

async function doCopy(c: CommandContext, merged: boolean): Promise<boolean> {
  const active = c.store.activeLayer();
  // Pixels are copied as they stand in the document: a scaled or turned layer
  // has to be drawn, only one at its own size can hand over its tiles.
  const plain = !!active && scaleXOf(active) === 1 && scaleYOf(active) === 1 && !active.rotation;
  if (!merged && flag('backgroundIo') && plain && active.surface?.bounds() && active.kind !== 'adjustment' && active.kind !== 'group' && c.store.selection.empty && !(active.maskEnabled && (active.maskSurface || active.mask))) {
    // A surface of its own (same tiles): painting on the layer must not change the clip.
    const s = active.surface.clone();
    c.clipboard.set(s.identity, active.x, active.y, active.styles ?? null, c.store.doc, s);
    c.status(s.width * s.height > 100_000_000
      ? `Copied ${s.width} × ${s.height} (internal only: above 100 MP).`
      : `Copied ${s.width} × ${s.height}.`);
    return true;
  }
  const r = await copyRegion(c, merged);
  if (!r) {
    c.status('Nothing to copy: the selection is empty on this layer.');
    return false;
  }
  // A plain copy keeps the layer's effects so they come back on paste; a merged copy already has them baked.
  c.clipboard.set(r.canvas, r.x, r.y, merged ? null : c.store.activeLayer()?.styles ?? null, c.store.doc);
  c.status(`Copied ${r.canvas.width} × ${r.canvas.height}${merged ? ', merged' : ''}.`);
  return true;
}
/** A new layer above the active one holding `canvas`, at (x, y) or centred. */
function pasteLayer(c: CommandContext, canvas: HTMLCanvasElement, name: string, x?: number, y?: number, styles?: LayerStyle | null): Layer {
  c.history.push();
  const s = c.store;
  const l = s.makeLayer(copyCanvas(canvas), name, 'image');
  if (styles) l.styles = styles;
  l.x = x ?? Math.round((s.doc.width - canvas.width) / 2);
  l.y = y ?? Math.round((s.doc.height - canvas.height) / 2);
  // Where Photoshop puts it: just above the active layer, in the same group,
  // or at the top of the group when the group itself is active. Inserting by
  // a flat index instead dropped a paste from inside a group to the top level.
  s.placeNew(l);
  s.doc.activeId = l.id;
  // As in Photoshop: the pasted pixels are the thing being worked on now.
  s.clearSelection();
  c.selectTool('move');
  // Cut and ready the new layer's tiles now, at the paste, not at the first
  // drag frame: a Move on a freshly pasted layer uploaded 69.6 MB to the GPU
  // in one 165 ms frame. Preparing them here leaves the drag to move what the
  // engine already holds.
  if (flag('tiles')) void prepareLayers([l]).then(() => c.refresh(true));
  done(c, `Pasted ${canvas.width} × ${canvas.height} as a new layer.`);
  return l;
}

/**
 * Paste from the internal clip or an outside image.
 *
 * `inPlace` (Paste in Place) always keeps the source position. A plain paste
 * of pixels copied from the same document does too: that is what makes
 * Ctrl+C, Ctrl+V read as "duplicate this layer", as it does in Photoshop.
 * Pixels from another document, or an outside image, are centred instead.
 */
export function pasteResolved(
  c: CommandContext,
  got: { kind: 'ours'; clip: Clip } | { kind: 'canvas'; canvas: HTMLCanvasElement },
  inPlace: boolean,
): void {
  if (got.kind === 'ours') {
    const sameDocument = got.clip.doc?.deref() === c.store.doc;
    const place = inPlace || sameDocument;
    if (flag('backgroundIo') && got.clip.surface) {
      c.history.push();
      const s = c.store;
      // The clip can be pasted again, so the new layer gets its own surface.
      const surf = got.clip.surface.clone();
      const l = s.makeLayer(newCanvas(1, 1), 'Pasted', 'image');
      attachSurface(l, surf);
      if (got.clip.styles) l.styles = got.clip.styles;
      // What is painted on it goes to the centre, not the empty rest of the layer.
      const at = surf.bounds() ?? { x: 0, y: 0, w: surf.width, h: surf.height };
      l.x = place ? got.clip.x : Math.round((s.doc.width - at.w) / 2 - at.x);
      l.y = place ? got.clip.y : Math.round((s.doc.height - at.h) / 2 - at.y);
      s.placeNew(l);
      s.doc.activeId = l.id;
      s.clearSelection();
      c.selectTool('move');
      done(c, `Pasted ${surf.width} × ${surf.height} as a new layer.`);
      return;
    }
    pasteLayer(c, got.clip.canvas, 'Pasted', place ? got.clip.x : undefined, place ? got.clip.y : undefined, got.clip.styles);
  } else {
    pasteLayer(c, got.canvas, 'Pasted image');
  }
}

/** For the paste event: an outside image file arrives as a blob. */
export async function pasteFile(c: CommandContext, file: File): Promise<void> {
  pasteLayer(c, await blobToCanvas(file), file.name && file.name !== 'image.png' ? file.name : 'Pasted image');
}

async function pasteFromMenu(c: CommandContext, inPlace: boolean): Promise<void> {
  const got = await c.clipboard.read();
  if (!got) {
    c.status('The clipboard is empty.');
    return;
  }
  pasteResolved(c, got, inPlace);
}

/** Copy the selected part of the active layer into a new layer above it (Ctrl+J). */
async function viaCopy(c: CommandContext, cut: boolean): Promise<void> {
  const s = c.store;
  const l = s.activeLayer();
  if (!l) return;
  if ((l.kind === 'group' || l.kind === 'adjustment') && !s.selection.empty) { c.status('Pick a pixel layer to copy a selection.'); return; }
  if (cut && (s.lockReason(l, 'pixels') || isLocked(s.doc, l, 'transparency'))) { c.status('Unlock the layer to cut pixels.'); return; }
  if (s.selection.empty) {
    c.history.push();
    s.duplicateActive();
    done(c, 'Layer duplicated.');
    return;
  }
  const r = await copyRegion(c, false);
  if (!r) {
    c.status('The selected area of this layer is empty.');
    return;
  }
  c.history.push();
  if (cut) { s.cutSelection(l); await s.selectionEdits; }
  const n = s.makeLayer(r.canvas, cut ? `${l.name} cut` : `${l.name} copy`, 'image');
  n.x = r.x;
  n.y = r.y;
  s.placeNew(n);
  s.doc.activeId = n.id;
  s.clearSelection();
  done(c, cut ? 'Cut to a new layer.' : 'Copied to a new layer.');
}

/** Clear or fill whichever surface of the active layer is being edited. */
function editSurface(c: CommandContext, fill: boolean): void | Promise<void> {
  const s = c.store;
  const l = s.activeLayer();
  if (!l) return;
  const why = s.targetLockReason(l, c.target());
  if (why) { c.status(why); return; }
  if (!fill && c.target() === 'pixels' && isLocked(s.doc, l, 'transparency')) { c.status('Unlock transparent pixels to clear.'); return; }
  // Fill reaches the whole canvas, also where it is bigger than the layer.
  const uncover = fill ? s.coverForPainting(l, c.target()) : () => {};
  // Tile by tile for a tiled selection or a layer no canvas can hold.
  const tiled = !!l.surface && c.target() === 'pixels' && (s.selection.tiled || Math.max(l.surface.width, l.surface.height) > 16384);
  if (tiled) return editTiles(c, l, fill, uncover);
  if (s.selection.tiled && Math.max(s.doc.width, s.doc.height) > 16384) { uncover(); c.status(TILED_SELECTION_LATER); return; }
  if (!fill && !s.selection.mask && !s.selection.tiled) {
    c.status('Select something to clear first.');
    return;
  }
  const finishCanvasEdit = (selMask?: HTMLCanvasElement | null): void => {
    const target = c.target();
    // Uncropped first, so the canvas kept for Lock Transparent Pixels lines up.
    uncover();
    s.uncrop(l);
    const before = l.canvas;
    c.history.push();
    if (fill) s.coverForPainting(l, target);
    s.materialize(l);
    s.detachTarget(l, target);
    const surface = s.surface(l, target);
    if (!surface) return;
    if (fill) fillSurface(surface, target === 'mask' ? '#ffffff' : c.brushSettings.color, l, s, selMask);
    else eraseSurface(surface, l, s, selMask);
    if (target === 'pixels') s.preserveAlpha(l, before);
    s.settle(l);
    done(c, fill ? 'Filled.' : 'Cleared.');
  };
  if (s.selection.tiled || (flag('tiles') && (l.surface || l.maskSurface))) {
    return (async () => {
      if (flag('tiles') && (l.surface || l.maskSurface)) await prepareLayers([l]);
      let selMask: HTMLCanvasElement | null | undefined;
      if (s.selection.tiled) {
        const st = await s.selection.ready();
        if (st) { await st.ready(); selMask = st.materialize(); }
        else selMask = null;
      }
      if (s.layers.includes(l)) finishCanvasEdit(selMask);
    })();
  }
  finishCanvasEdit();
}

/** `editSurface` on a tiled layer's pixels: the same fill or clear, one tile at a time. */
async function editTiles(c: CommandContext, l: Layer, fill: boolean, uncover: () => void): Promise<void> {
  const s = c.store, doc = s.doc, source = l.surface!;
  const tiles = s.selection.tiled ? await s.selection.ready() : null;
  const sel = tiles ?? s.selection.mask;
  if (!fill && !sel) { c.status('Select something to clear first.'); return; }
  const selection = sel ? { mask: sel, layer: l, doc } : null;
  const area = selection ? selectionArea(selection, source.width, source.height) : null;
  if (selection && !area) { uncover(); c.status('The selection does not reach this layer.'); return; }
  const mask = selection ? (x: number, y: number, w: number, h: number) => maskTile(selection, x, y, w, h) : null;
  const out = fill
    ? await fillTiles(source, c.brushSettings.color, mask, area, isLocked(doc, l, 'transparency'))
    : await eraseTiles(source, mask!, area!);
  if (!s.layers.includes(l) || l.surface !== source) return;
  // Pushed once there is something to undo: a fill the layer outran leaves no step.
  uncover();
  c.history.push(fill ? 'Fill' : 'Clear');
  if (fill) s.coverForPainting(l, 'pixels');
  l.surface = out;
  done(c, fill ? 'Filled.' : 'Cleared.');
}

// ------------------------------------------------------------------ select

function modify(c: CommandContext, label: string, unit: string, max: number, fn: (r: number) => (sd: number, a: number) => number, halo = (r: number) => r + 2): Promise<void> {
  const selection = c.store.selection;
  if (selection.empty) return Promise.resolve();
  return c.askNumber(label, `${label} by`, 4, 1, max, unit).then(async (r) => {
    if (r === null) return;
    if (selection.tiled) {
      // Tile by tile, reading only `halo` pixels around each: the same distance
      // field, so the same bytes, without a document-sized mask.
      const source = await selection.ready();
      if (!source) return;
      const out = await reshapeSurface(source, fn(r), halo(r));
      if (!selection.tiled || (await selection.ready()) !== source) return;
      c.history.push();
      selection.restore({ tiles: Promise.resolve(out) });
      c.refreshChrome();
      return;
    }
    // A selection that went tiled while the prompt was open has no canvas here.
    const mask = selection.mask;
    if (!mask) { c.status(TILED_SELECTION_LATER); return; }
    c.history.push();
    selection.restore(reshapeMask(mask, c.store.doc, fn(r)));
    c.refreshChrome();
  });
}

// ------------------------------------------------------------------ layers

async function mergeVisible(c: CommandContext, flatten: boolean): Promise<void> {
  const s = c.store;
  const visible = s.doc.layers.filter((l) => isShown(s.doc, l));
  if (!flatten && visible.length < 2) return;
  let out: Layer;
  if(flag('tiles')){
    const version=c.history.version,doc={...s.doc,layers:(flatten?s.doc.layers:visible).map(snapshotLayer),matte:flatten?s.doc.matte:'rgba(0,0,0,0)'};
    if(flag('deferredFlatten') && doc.width * doc.height >= 2048 * 2048){
      const { surface, ready } = c.store.serviceCompositor.compositeSurfaceProgressive(doc);
      c.history.push();out=s.makeLayer(newCanvas(1,1),flatten?'Background':'Merged','paint');attachSurface(out,surface);
      if (flatten) {
        s.doc.layers = [out];
      } else {
        const top = s.doc.layers.indexOf(visible[visible.length - 1]!);
        s.doc.layers.splice(top + 1, 0, out);
        s.doc.layers = s.doc.layers.filter((l) => !visible.includes(l) || l === out);
        s.fixOrphans();
      }
      s.doc.activeId = out.id;
      done(c, flatten ? 'Flattening…' : 'Merging visible…');
      void ready.then(() => { c.status(flatten ? 'Flattened.' : 'Visible layers merged.'); c.refresh(false); });
      return;
    }
    const surface=await c.store.serviceCompositor.compositeSurface(doc);
    if(c.history.version!==version)return;
    c.history.push();out=s.makeLayer(newCanvas(1,1),flatten?'Background':'Merged','paint');attachSurface(out,surface);
  }else{
    c.history.push();
    const merged=copyCanvas(compose(s, flatten?s.doc:{...s.doc,matte:'rgba(0,0,0,0)',layers:visible}));
    out=s.makeLayer(merged,flatten?'Background':'Merged','paint');
  }
  if (flatten) {
    s.doc.layers = [out];
  } else {
    // In the place of the topmost visible layer; hidden layers stay put.
    const top = s.doc.layers.indexOf(visible[visible.length - 1]!);
    s.doc.layers.splice(top + 1, 0, out);
    s.doc.layers = s.doc.layers.filter((l) => !visible.includes(l) || l === out);
    s.fixOrphans();
  }
  s.doc.activeId = out.id;
  done(c, flatten ? 'Flattened.' : 'Visible layers merged.');
}

/**
 * A layer whose pixels have just been mirrored: turn the plane so that mirror
 * is the one on screen. The line a single layer mirrors about is its own
 * centre, which is why a flip leaves a layer where it is.
 */
function afterFlip(l: Layer, w: number, h: number, axis: 'x' | 'y'): void {
  const p = placementOf(l), middle = layerToDoc(p, w / 2, h / 2);
  const flipped = flippedPlacement(p, w, h, axis, axis === 'x' ? middle.x : middle.y);
  l.x = flipped.x; l.y = flipped.y; l.rotation = flipped.rotation;
}

/** The same, for a whole canvas flipped: the mirror's line is the document's. */
function afterCanvasFlip(l: Layer, w: number, h: number, axis: 'x' | 'y', doc: { width: number; height: number }): void {
  // A group has no pixels: its mask is what the placement places.
  if (l.kind === 'group') { w = l.maskSurface?.width ?? l.mask?.width ?? w; h = l.maskSurface?.height ?? l.mask?.height ?? h; }
  const flipped = flippedPlacement(placementOf(l), w, h, axis, axis === 'x' ? doc.width / 2 : doc.height / 2);
  l.x = flipped.x; l.y = flipped.y; l.rotation = flipped.rotation;
}

/** Edit › Transform › Rotate: the active layer, group or highlighted set, turned in place. */
function rotateLayers(c: CommandContext, degrees: number): void {
  const why = turnLayers(c.store, degrees, () => c.history.push(`Rotate ${degrees === 180 ? '180°' : degrees > 0 ? '90° CW' : '90° CCW'}`));
  if (why) { c.status(why); return; }
  done(c);
}

async function flipLayer(c: CommandContext, horizontal: boolean): Promise<void> {
  const l = c.store.activeLayer();
  if (!l) return;
  const why = c.store.lockReason(l, 'pixels') || c.store.lockReason(l, 'position');
  if (why) { c.status(why); return; }
  c.history.push();
  if (l.surface) {
    if (flag('deferredTiles') && canDefer()) {
      const p = deferFlip(l.surface, horizontal);
      const m = l.maskSurface ? deferFlip(l.maskSurface, horizontal) : null;
      l.surface = p; if (m) l.maskSurface = m;
      afterFlip(l, p.width, p.height, horizontal ? 'x' : 'y');
      done(c);
      return;
    }
    // Tiled: mirrored tile by tile, never as one canvas.
    const pixels = l.surface, mask = l.maskSurface;
    const [p, m] = await Promise.all([flipTiles(pixels, horizontal), mask ? flipTiles(mask, horizontal) : null]);
    if (!c.store.layers.includes(l) || l.surface !== pixels || l.maskSurface !== mask) return;
    l.surface = p; if (m) l.maskSurface = m;
    afterFlip(l, p.width, p.height, horizontal ? 'x' : 'y');
    done(c);
    return;
  }
  // Flipped within the layer's own extent, so that has to be the real one.
  c.store.uncrop(l);
  l.canvas = flipped(l.canvas, horizontal);
  if (l.mask) l.mask = flipped(l.mask, horizontal);
  afterFlip(l, l.canvas.width, l.canvas.height, horizontal ? 'x' : 'y');
  done(c);
}

async function flipCanvas(c: CommandContext, horizontal: boolean): Promise<void> {
  const s = c.store, doc = s.doc;
  c.history.push();
  // `flipTiles` hands the event loop a turn every ~12 ms, so an undo, a crop or
  // another document can land between two layers. What this loop holds is then
  // no longer what is on screen, and writing it would change an abandoned stack
  // after its undo had already been applied. So nothing is written while the
  // surfaces are computed: every result is collected first, one check decides,
  // and only then is the document flipped as a whole, synchronously. Assigning
  // each layer as it came back left half a document mirrored when the check
  // failed in the middle, under a single "Flip" step that described neither
  // half. `flipLayer` makes the same check before installing its result.
  const version = c.history.version;
  const live = (): boolean => s.doc === doc && c.history.version === version;
  const axis = horizontal ? 'x' : 'y';
  const mirror = horizontal ? [-1, 0, 0, 1, doc.width, 0] as const : [1, 0, 0, -1, 0, doc.height] as const;
  if (flag('deferredTiles') && canDefer() && doc.layers.every(l => !!l.surface)) {
    for (const l of doc.layers) {
      const p = deferFlip(l.surface!, horizontal);
      const m = l.maskSurface ? deferFlip(l.maskSurface, horizontal) : null;
      l.surface = p; if (m) l.maskSurface = m;
      afterCanvasFlip(l, p.width, p.height, axis, doc);
    }
    const sel = s.selection.mask;
    if (sel) s.selection.restore(flipped(sel, horizontal));
    else s.selection.reshape((tiles) => flipSurface(tiles, horizontal));
    mapMarks(doc, mirror);
    done(c);
    return;
  }
  const tileFlips: { layer: Layer; pixels: NonNullable<Layer['surface']>; mask: Layer['maskSurface']; width: number; height: number }[] = [];
  const canvasFlips: { layer: Layer; canvas: HTMLCanvasElement; mask: HTMLCanvasElement | null; width: number; height: number }[] = [];
  for (const l of doc.layers) {
    if (l.surface) {
      const [p, m] = await Promise.all([flipTiles(l.surface, horizontal), l.maskSurface ? flipTiles(l.maskSurface, horizontal) : null]);
      tileFlips.push({ layer: l, pixels: p, mask: m ?? undefined, width: p.width, height: p.height });
      continue;
    }
    // Flipped within the layer's own extent, so that has to be the real one.
    s.uncrop(l);
    const canvas = flipped(l.canvas, horizontal), mask = l.mask ? flipped(l.mask, horizontal) : null;
    canvasFlips.push({ layer: l, canvas, mask, width: canvas.width, height: canvas.height });
  }
  const sel = s.selection.mask;
  const selection = sel ? flipped(sel, horizontal) : null;
  if (!live()) { c.status('Flip cancelled: the document changed while its layers were being flipped.'); return; }
  for (const f of tileFlips) {
    if (!doc.layers.includes(f.layer)) continue;
    f.layer.surface = f.pixels;
    if (f.mask) f.layer.maskSurface = f.mask;
    afterCanvasFlip(f.layer, f.width, f.height, axis, doc);
  }
  for (const f of canvasFlips) {
    if (!doc.layers.includes(f.layer)) continue;
    f.layer.canvas = f.canvas;
    if (f.mask) f.layer.mask = f.mask;
    afterCanvasFlip(f.layer, f.width, f.height, axis, doc);
  }
  if (selection) s.selection.restore(selection);
  else s.selection.reshape((tiles) => flipSurface(tiles, horizontal));
  mapMarks(doc, mirror);
  done(c);
}

/** Layer › Group / Ungroup / Clipping Mask / Lock: the Layers panel's structure from the menu and keys. */
function groupLayer(c: CommandContext): void {
  const s = c.store;
  if (!s.layerTargets().length) return;
  c.history.push('Group Layers');
  s.groupActive();
  const released = s.groupReleased.map((l) => `“${l.name}”`).join(', ');
  done(c, released ? `Grouped. Clipping released on ${released}: the base stayed outside the group.` : 'Grouped.');
}

function ungroupLayer(c: CommandContext): void {
  const s = c.store;
  const groups = s.layerTargets().filter((l) => l.kind === 'group');
  if (!groups.length) { c.status('Select a group to ungroup.'); return; }
  // Say what the group was doing that its children cannot: ungrouping drops it.
  const losses = [...new Set(groups.flatMap((g) => s.ungroupLosses(g)))];
  c.history.push('Ungroup Layers');
  s.ungroupSelected();
  done(c, losses.length ? `Ungrouped: ${losses.join(', ')} removed.` : 'Ungrouped.');
}

function clipLayer(c: CommandContext): void {
  const s = c.store, targets = s.layerTargets();
  if (!targets.length) return;
  // Mixed selection clips; an all-clipped one releases (Photoshop's toggle).
  const clip = targets.some((l) => !l.clip);
  c.history.push(clip ? 'Clip Layers' : 'Release Clipping');
  for (const l of targets) { if (clip) l.clip = true; else s.releaseClipping(l); }
  done(c, clip ? `Clipped ${targets.length} layer${targets.length === 1 ? '' : 's'} to the layer below.` : 'Clipping mask released.');
}

function lockAllLayer(c: CommandContext): void {
  const targets = c.store.layerTargets();
  if (!targets.length) return;
  const lock = !targets.every((l) => l.lockAll);
  c.history.push(lock ? 'Lock Layers' : 'Unlock Layers');
  for (const l of targets) l.lockAll = lock;
  done(c, lock ? `${targets.length} layer${targets.length === 1 ? '' : 's'} locked.` : `${targets.length} layer${targets.length === 1 ? '' : 's'} unlocked.`);
}

function arrange(c: CommandContext, to: 'front' | 'back' | 1 | -1): void {
  const s = c.store;
  if (!s.layerTargets().length) return;
  const label = to === 'front' ? 'Bring to Front' : to === 'back' ? 'Send to Back' : to > 0 ? 'Bring Forward' : 'Send Backward';
  c.history.push(label);
  // One block for the whole selection, keeping its internal order.
  s.arrangeSelected(to);
  done(c);
}

// ------------------------------------------------------------------ the list

const COMMANDS: Command[] = [
  // File
  { id: 'file.new', label: 'New…', menu: ['File'], reads: 'none', run: (c) => c.shell.newDocument() },
  { id: 'file.open', label: 'Open…', menu: ['File'], shortcut: 'Ctrl+O', reads: 'none', run: (c) => c.shell.open() },
  { id: 'file.saveProject', label: 'Save', menu: ['File'], shortcut: 'Ctrl+S', separatorBefore: true, reads: 'none', run: (c) => c.shell.saveProject() },
  { id: 'file.saveProjectAs', label: 'Save As…', menu: ['File'], shortcut: 'Ctrl+Shift+S', reads: 'none', run: (c) => c.shell.saveProjectAs() },
  { id: 'file.export', label: 'Export Image…', menu: ['File'], shortcut: 'Ctrl+Alt+Shift+W', reads: 'none', run: (c) => c.shell.exportImage() },
  { id: 'file.exportClean', label: 'Export Clean Image…', menu: ['File'], shortcut: 'Ctrl+Alt+Shift+E', reads: 'none', run: (c) => c.shell.exportClean() },
  { id: 'file.exportPdf', label: 'Export Notebook as PDF…', menu: ['File'], reads: 'none', run: (c) => c.shell.exportPdf?.() },

  // Edit
  {
    id: 'edit.undo', label: (c) => (c.history.undoLabel ? `Undo ${c.history.undoLabel}` : 'Undo'), menu: ['Edit'], shortcut: 'Ctrl+Z', reads: 'none',
    enabled: (c) => c.history.canUndo,
    run: (c) => c.store.deferPanel(() => { c.history.undo(); done(c); }),
  },
  {
    id: 'edit.redo', label: (c) => (c.history.redoLabel ? `Redo ${c.history.redoLabel}` : 'Redo'), menu: ['Edit'], shortcut: 'Ctrl+Shift+Z / Ctrl+Y', reads: 'none',
    enabled: (c) => c.history.canRedo,
    run: (c) => c.store.deferPanel(() => { c.history.redo(); done(c); }),
  },
  {
    id: 'edit.cut', label: 'Cut', menu: ['Edit'], shortcut: 'Ctrl+X', separatorBefore: true, tileNative: true, reads: 'active',
    enabled: (c) => hasLayer(c) && hasSelection(c),
    run: async (c) => {
      const l = c.store.activeLayer();
      if (!l || c.store.lockReason(l, 'pixels') || isLocked(c.store.doc, l, 'transparency')) { c.status('Unlock the layer to cut pixels.'); return; }
      if (!(await doCopy(c, false))) return;
      c.history.push();
      c.store.cutSelection(l);
      await c.store.selectionEdits;
      done(c, 'Cut.');
    },
  },
  { id: 'edit.copy', label: 'Copy', menu: ['Edit'], shortcut: 'Ctrl+C', tileNative: true, reads: 'active', enabled: hasLayer, run: async (c) => { await doCopy(c, false); } },
  { id: 'edit.copyMerged', label: 'Copy Merged', menu: ['Edit'], shortcut: 'Ctrl+Shift+C', tileNative: true, reads: 'document', run: async (c) => { await doCopy(c, true); } },
  { id: 'edit.paste', label: 'Paste', menu: ['Edit'], shortcut: 'Ctrl+V', reads: 'none', run: (c) => pasteFromMenu(c, false) },
  {
    id: 'edit.pasteSpecial.pasteInPlace', label: 'Paste in Place', menu: ['Edit'], shortcut: 'Ctrl+Shift+V', reads: 'none',
    run: (c) => pasteFromMenu(c, true),
  },
  {
    id: 'edit.clear', label: 'Clear', menu: ['Edit'], shortcut: 'Delete / Backspace', tileNative: true, reads: 'active',
    enabled: (c) => hasLayer(c) && hasSelection(c),
    run: (c) => editSurface(c, false),
  },
  {
    id: 'edit.fill', label: 'Fill with Brush Colour', menu: ['Edit'], shortcut: 'Shift+F5', separatorBefore: true, tileNative: true, reads: 'active',
    enabled: hasLayer,
    run: (c) => editSurface(c, true),
  },
  { id: 'edit.find', label: 'Find…', menu: ['Edit'], shortcut: 'Ctrl+F', separatorBefore: true, reads: 'none', run: (c) => c.shell.openFind?.() },
  { id: 'edit.freeTransform', label: 'Free Transform', menu: ['Edit'], shortcut: 'Ctrl+Alt+T / Ctrl+T', reads: 'none', enabled: hasLayer, run: (c) => c.selectTool('transform') },
  { id: 'edit.puppetWarp', label: 'Puppet Warp', menu: ['Edit'], reads: 'none', enabled: hasLayer, run: (c) => c.shell.warp('puppet') },
  { id: 'edit.transform.warp', label: 'Warp', menu: ['Edit', 'Transform'], reads: 'none', enabled: hasLayer, run: (c) => c.shell.warp('warp') },
  { id: 'edit.transform.distort', label: 'Distort', menu: ['Edit', 'Transform'], reads: 'none', enabled: hasLayer, run: (c) => c.shell.warp('distort') },
  { id: 'edit.transform.perspective', label: 'Perspective', menu: ['Edit', 'Transform'], reads: 'none', enabled: hasLayer, run: (c) => c.shell.warp('perspective') },
  { id: 'edit.transform.rotate180', label: 'Rotate 180°', menu: ['Edit', 'Transform'], separatorBefore: true, reads: 'selection', enabled: hasLayer, run: (c) => rotateLayers(c, 180) },
  { id: 'edit.transform.rotate90cw', label: 'Rotate 90° Clockwise', menu: ['Edit', 'Transform'], reads: 'selection', enabled: hasLayer, run: (c) => rotateLayers(c, 90) },
  { id: 'edit.transform.rotate90ccw', label: 'Rotate 90° Counter Clockwise', menu: ['Edit', 'Transform'], reads: 'selection', enabled: hasLayer, run: (c) => rotateLayers(c, -90) },
  { id: 'edit.transform.flipHorizontal', label: 'Flip Layer Horizontal', menu: ['Edit'], tileNative: true, reads: 'active', enabled: hasLayer, run: (c) => flipLayer(c, true) },
  { id: 'edit.transform.flipVertical', label: 'Flip Layer Vertical', menu: ['Edit'], tileNative: true, reads: 'active', enabled: hasLayer, run: (c) => flipLayer(c, false) },

  // Image
  {
    id: 'image.cropToSelection', label: 'Crop to Selection', menu: ['Image'], reads: 'document', enabled: hasSelection,
    run: (c) => {
      const b = c.store.selectionBounds();
      if (!b) return;
      const frame = { x: b.x, y: b.y, width: b.width, height: b.height };
      // A crop that would not move the frame is not an edit, and must not leave
      // an undo step that undoes nothing.
      if (!c.store.cropChanges(frame)) { c.status('The selection already covers the whole document.'); return; }
      c.history.push();
      c.store.cropDocument(frame);
      done(c, `Cropped to ${Math.round(b.width)} × ${Math.round(b.height)}.`);
    },
  },
  { id: 'image.imageRotation.flipCanvasHorizontal', label: 'Flip Canvas Horizontal', menu: ['Image'], separatorBefore: true, tileNative: true, reads: 'document', run: (c) => flipCanvas(c, true) },
  { id: 'image.imageRotation.flipCanvasVertical', label: 'Flip Canvas Vertical', menu: ['Image'], tileNative: true, reads: 'document', run: (c) => flipCanvas(c, false) },

  ...IMAGE_GEOMETRY_COMMANDS,
  { id: 'image.autoTone', label: 'Auto Tone', menu: ['Image'], shortcut: 'Ctrl+Shift+L', reads: 'active', enabled: hasLayer, run: (c) => c.shell.autoAdjust('tone') },
  { id: 'image.autoContrast', label: 'Auto Contrast', menu: ['Image'], shortcut: 'Ctrl+Alt+Shift+L', reads: 'active', enabled: hasLayer, run: (c) => c.shell.autoAdjust('contrast') },
  { id: 'image.autoColor', label: 'Auto Color', menu: ['Image'], shortcut: 'Ctrl+Shift+B', reads: 'active', enabled: hasLayer, run: (c) => c.shell.autoAdjust('color') },
  { id: 'image.adjustments.equalize', label: 'Equalize', menu: ['Image', 'Adjustments'], reads: 'active', enabled: hasLayer, run: (c) => c.shell.autoAdjust('equalize') },
  { id: 'image.adjustments.desaturate', label: 'Desaturate', menu: ['Image', 'Adjustments'], shortcut: 'Ctrl+Shift+U', reads: 'active', enabled: hasLayer, run: (c) => c.shell.autoAdjust('desaturate') },

  // Layer
  {
    id: 'layer.hideLayers', label: (c) => (c.store.layerTargets().some((l) => l.visible) ? 'Hide Layers' : 'Show Layers'), menu: ['Layer'], shortcut: 'Ctrl+,', reads: 'none', enabled: hasLayer,
    run: (c) => {
      const targets = c.store.layerTargets(), show = !targets.some((l) => l.visible);
      c.history.push(show ? 'Show Layers' : 'Hide Layers');
      for (const l of targets) l.visible = show;
      done(c);
    },
  },
  { id: 'select.deselectLayers', label: 'Deselect Layers', menu: ['Select'], reads: 'none', enabled: hasLayer, run: (c) => { c.store.deselectLayers(); c.refreshChrome(); } },
  {
    id: 'layer.new.layer', label: 'New Layer', menu: ['Layer'], shortcut: 'Ctrl+Alt+Shift+N', reads: 'none',
    run: (c) => { c.history.push('New Layer'); c.store.addPaintLayer(); done(c); },
  },
  {
    id: 'layer.new.shading', label: 'New Shading Layer', menu: ['Layer'], reads: 'none',
    enabled: (c) => {
      const active = c.store.activeLayer();
      if (!active) return 'Pick a layer or a group to shade.';
      const base = shadingBaseOf(c.store.doc, active);
      if (!base) return 'There is no layer below to clip to.';
      return base.kind === 'adjustment' ? 'An adjustment cannot be shaded: pick a layer or a group.' : true;
    },
    run: (c) => {
      const base = shadingBaseOf(c.store.doc, c.store.activeLayer()!)!;
      c.history.push('New Shading Layer');
      c.store.doc.activeId = c.store.addShadingLayer(base).id;
      done(c);
    },
  },
  { id: 'layer.new.viaCopy', label: 'Layer via Copy', menu: ['Layer'], shortcut: 'Ctrl+J', tileNative: true, reads: 'active', enabled: hasLayer, run: (c) => viaCopy(c, false) },
  { id: 'layer.new.viaCut', label: 'Layer via Cut', menu: ['Layer'], shortcut: 'Ctrl+Shift+J', tileNative: true, reads: 'active', enabled: (c) => hasLayer(c) && hasSelection(c), run: (c) => viaCopy(c, true) },
  {
    id: 'layer.duplicate', label: 'Duplicate Layer', menu: ['Layer'], reads: 'none', enabled: hasLayer,
    run: (c) => { c.history.push('Duplicate Layer'); c.store.duplicateSelected(); done(c); },
  },
  {
    id: 'layer.delete', label: 'Delete Layer', menu: ['Layer'], reads: 'none', enabled: hasLayer,
    run: (c) => {
      const locked = c.store.layerTargets().find((l) => isLocked(c.store.doc, l, 'all'));
      if (locked) { c.status(`"${locked.name}" is locked: unlock it to delete it.`); return; }
      c.history.push('Delete Layer'); c.store.deleteSelected(); done(c);
    },
  },
  {
    id: 'layer.rasterizeType', label: 'Rasterize Type', menu: ['Layer', 'Rasterize'], reads: 'none',
    enabled: (c) => Boolean(c.store.activeLayer()?.text) || 'Select an editable text layer to rasterize.',
    run: (c) => {
      const l = c.store.activeLayer();
      if (!l?.text) return;
      c.history.push('Rasterize Type');
      delete l.text;
      done(c, 'Text layer rasterized.');
    },
  },
  ...LAYER_STYLE_COMMANDS,
  {
    id: 'layer.mergeDown',
    // One shortcut, two behaviours: a set or a group is Merge Layers.
    label: (c) => (c.store.layerTargets().length > 1 || c.store.activeLayer()?.kind === 'group' ? 'Merge Layers' : 'Merge Down'),
    menu: ['Layer'], shortcut: 'Ctrl+E', separatorBefore: true, tileNative: true, reads: 'selection',
    enabled: (c) => (c.store.layerTargets().length > 1 || c.store.activeLayer()?.kind === 'group'
      ? c.store.mergeLayersBlocker() ?? true : c.store.mergeDownBlocker() ?? true),
    run: async (c) => {
      const big = (s: { width: number; height: number } | undefined): boolean => !!s && Math.max(s.width, s.height) > 16384;
      if (c.store.layerTargets().length > 1 || c.store.activeLayer()?.kind === 'group') {
        const why = c.store.mergeLayersBlocker();
        if (why) { c.status(why); return; }
        if (flag('tiles') && !big(c.store.doc)) {
          const unit = new Set<Layer>();
          for (const t of c.store.layerTargets()) { unit.add(t); if (t.kind === 'group') for (const k of descendantsOf(c.store.doc, t.id)) unit.add(k); }
          const doc = c.store.doc, targets = c.store.layerTargets();
          await prepareLayers([...unit]);
          if (!sameTargets(c, doc, targets, () => c.store.mergeLayersBlocker())) return;
        }
        c.history.push('Merge Layers');
        done(c, c.store.mergeLayers() ?? 'Layers merged.');
        return;
      }
      const why = c.store.mergeDownBlocker();
      if (why) { c.status(why); return; }
      const top = c.store.activeLayer();
      const idx = top ? c.store.doc.layers.indexOf(top) : -1;
      const below = idx > 0 ? c.store.doc.layers[idx - 1] : null;
      if (flag('tiles') && top && below && !big(c.store.doc) && !big(top.surface) && !big(below.surface)) {
        const doc = c.store.doc, targets = c.store.layerTargets();
        await prepareLayers([top, below]);
        if (!sameTargets(c, doc, targets, () => c.store.mergeDownBlocker())) return;
      }
      c.history.push('Merge Down'); const refused = c.store.mergeDown(); done(c, refused ?? undefined);
    },
  },
  {
    id: 'layer.mergeLayers', label: 'Merge Layers', menu: ['Layer'], tileNative: true, reads: 'selection',
    enabled: (c) => c.store.mergeLayersBlocker() ?? true,
    run: async (c) => {
      const why = c.store.mergeLayersBlocker();
      if (why) { c.status(why); return; }
      if (flag('tiles') && Math.max(c.store.doc.width, c.store.doc.height) <= 16384) {
        const unit = new Set<Layer>();
        for (const t of c.store.layerTargets()) { unit.add(t); if (t.kind === 'group') for (const k of descendantsOf(c.store.doc, t.id)) unit.add(k); }
        const doc = c.store.doc, targets = c.store.layerTargets();
        await prepareLayers([...unit]);
        if (!sameTargets(c, doc, targets, () => c.store.mergeLayersBlocker())) return;
      }
      c.history.push('Merge Layers');
      done(c, c.store.mergeLayers() ?? 'Layers merged.');
    },
  },
  { id: 'layer.mergeVisible', label: 'Merge Visible', menu: ['Layer'], shortcut: 'Ctrl+Shift+E', reads: 'none', run: (c) => mergeVisible(c, false) },
  { id: 'layer.group', label: 'Group Layers', menu: ['Layer'], shortcut: 'Ctrl+G', separatorBefore: true, reads: 'none', enabled: hasLayer, run: groupLayer },
  {
    id: 'layer.ungroup', label: 'Ungroup Layers', menu: ['Layer'], shortcut: 'Ctrl+Shift+G', reads: 'none',
    enabled: (c) => c.store.layerTargets().some((l) => l.kind === 'group') || 'Select a group to ungroup.',
    run: ungroupLayer,
  },
  { id: 'layer.newGroup', label: 'New Group', menu: ['Layer'], reads: 'none', run: (c) => { c.history.push('New Group'); c.store.addGroup(); done(c); } },
  { id: 'layer.clippingMask', label: 'Create / Release Clipping Mask', menu: ['Layer'], shortcut: 'Ctrl+Alt+G', reads: 'none', enabled: hasLayer, run: clipLayer },
  { id: 'layer.lockAll', label: 'Lock / Unlock Layer', menu: ['Layer'], shortcut: '/', reads: 'none', enabled: hasLayer, run: lockAllLayer },
  {
    id: 'layer.releaseAllClipping', label: 'Release All Clipping Masks', menu: ['Layer'], reads: 'none',
    enabled: (c) => c.store.layerTargets().some((l) => l.clip || c.store.clipChainAbove(l).length > 0) || 'Nothing on this selection is clipped.',
    run: (c) => {
      const s = c.store;
      c.history.push('Release Clipping');
      let n = 0;
      for (const l of s.layerTargets()) n += s.releaseClipping(l);
      done(c, n ? `${n} clipping mask${n === 1 ? '' : 's'} released.` : 'Nothing to release.');
    },
  },
  { id: 'layer.flatten', label: 'Flatten Image', menu: ['Layer'], reads: 'none', run: (c) => mergeVisible(c, true) },
  {
    id: 'layer.arrange.reverse', label: 'Reverse Layer Order', menu: ['Layer'], reads: 'none',
    enabled: (c) => c.store.reverseBlocker() ?? true,
    run: (c) => { c.history.push('Reverse Layer Order'); c.store.reverseSelected(); done(c); },
  },
  { id: 'layer.arrange.bringToFront', label: 'Bring to Front', menu: ['Layer'], shortcut: 'Ctrl+Shift+]', separatorBefore: true, reads: 'none', enabled: hasLayer, run: (c) => arrange(c, 'front') },
  { id: 'layer.arrange.bringForward', label: 'Bring Forward', menu: ['Layer'], shortcut: 'Ctrl+]', reads: 'none', enabled: (c) => c.store.arrangeBlocker(1) ?? true, run: (c) => arrange(c, 1) },
  { id: 'layer.arrange.sendBackward', label: 'Send Backward', menu: ['Layer'], shortcut: 'Ctrl+[', reads: 'none', enabled: (c) => c.store.arrangeBlocker(-1) ?? true, run: (c) => arrange(c, -1) },
  { id: 'layer.arrange.sendToBack', label: 'Send to Back', menu: ['Layer'], shortcut: 'Ctrl+Shift+[', reads: 'none', enabled: (c) => (c.store.activeLayer() ? true : 'Select a layer to move.'), run: (c) => arrange(c, 'back') },

  // Select
  {
    id: 'select.all', label: 'All', menu: ['Select'], shortcut: 'Ctrl+A', tileNative: true, reads: 'none',
    run: (c) => {
      const d = c.store.doc;
      c.history.push();
      c.store.setSelection(maskFromRect(0, 0, d.width, d.height, d), 'replace');
      c.refreshChrome();
    },
  },
  {
    id: 'select.allLayers', label: 'All Layers', menu: ['Select'], shortcut: 'Ctrl+Alt+A', reads: 'none',
    enabled: (c) => c.store.layers.length > 0 || 'There are no layers to select.',
    run: (c) => { c.store.selectAllLayers(); c.refreshChrome(); },
  },
  {
    id: 'select.deselect', label: 'Deselect', menu: ['Select'], shortcut: 'Ctrl+D', tileNative: true, reads: 'none', enabled: hasSelection,
    run: (c) => {
      lastSelection = { mask: c.store.selection.snapshot(), doc: docId(c.store.doc), width: c.store.doc.width, height: c.store.doc.height };
      c.history.push();
      c.store.clearSelection();
      c.refreshChrome();
    },
  },
  {
    id: 'select.reselect', label: 'Reselect', menu: ['Select'], shortcut: 'Ctrl+Shift+D', tileNative: true, reads: 'none',
    enabled: (c) => reselectable(c.store) !== null || 'Nothing to reselect: the document changed since the last Deselect.',
    run: (c) => {
      const mask = reselectable(c.store);
      if (!mask) { c.status('Nothing to reselect: the document changed since the last Deselect.'); return; }
      c.history.push();
      c.store.selection.restore(mask);
      c.refreshChrome();
    },
  },
  {
    id: 'select.inverse', label: 'Inverse', menu: ['Select'], shortcut: 'Ctrl+Shift+I / Shift+F7', tileNative: true, reads: 'none', enabled: hasSelection,
    run: (c) => { c.history.push(); c.store.invertSelection(); c.refreshChrome(); },
  },
  {
    // Above 16384 px the models read bounded sources (objectSource.ts), never layer.canvas.
    id: 'select.subject', label: 'Subject', menu: ['Select'], separatorBefore: true, tileNative: true, reads: 'none',
    run: (c) => c.shell.selectSubject(),
  },
  {
    id: 'select.selectAndMask', label: 'Select and Mask…', menu: ['Select'], shortcut: 'Ctrl+Alt+R', reads: 'document', enabled: hasSelection,
    run: (c) => c.shell.selectAndMask(),
  },
  {
    // Samples the active layer alone, placed on the document (App.layerPicture).
    id: 'select.colorRange', label: 'Color Range…', menu: ['Select'], reads: 'active',
    run: (c) => c.shell.colorRange(),
  },
  {
    id: 'select.modify.feather', label: 'Feather…', menu: ['Select', 'Modify'], shortcut: 'Shift+F6', separatorBefore: true, tileNative: true, reads: 'none', enabled: hasSelection,
    run: async (c) => {
      const r = await c.askNumber('Feather selection', 'Radius', 8, 1, 250, 'px');
      if (r === null) return;
      c.history.push();
      c.store.featherSelection(r);
      c.refreshChrome();
    },
  },
  {
    id: 'select.modify.expand', label: 'Expand…', menu: ['Select', 'Modify'], tileNative: true, reads: 'none', enabled: hasSelection,
    run: (c) => modify(c, 'Expand', 'px', 500, (r) => (sd) => r - sd + 0.5),
  },
  {
    id: 'select.modify.contract', label: 'Contract…', menu: ['Select', 'Modify'], tileNative: true, reads: 'none', enabled: hasSelection,
    run: (c) => modify(c, 'Contract', 'px', 500, (r) => (sd) => -sd - r + 0.5),
  },
  {
    id: 'select.modify.border', label: 'Border…', menu: ['Select', 'Modify'], tileNative: true, reads: 'none', enabled: hasSelection,
    run: (c) => modify(c, 'Border', 'px', 200, (r) => (sd) => r / 2 - Math.abs(sd) + 0.5, (r) => r / 2 + 2),
  },
  {
    id: 'select.modify.smooth', label: 'Smooth…', menu: ['Select', 'Modify'], tileNative: true, reads: 'none', enabled: hasSelection,
    run: async (c) => {
      const selection = c.store.selection;
      if (selection.empty) return;
      const r = await c.askNumber('Smooth selection', 'Radius', 4, 1, 100, 'px');
      if (r === null) return;
      // Blur, then pull back to a crisp edge where the blur crosses half.
      if (selection.tiled) {
        const source = await selection.ready();
        if (!source) return;
        const soft = await featherSurface(source, r / 2);
        const out = await reshapeSurface(soft, (sd) => 0.5 - sd, 3);
        if (!selection.tiled || (await selection.ready()) !== source) return;
        c.history.push();
        selection.restore({ tiles: Promise.resolve(out) });
        c.refreshChrome();
        return;
      }
      const mask = selection.mask;
      if (!mask) { c.status(TILED_SELECTION_LATER); return; }
      const d = c.store.doc;
      const soft = newCanvas(d.width, d.height);
      const sc = ctx2d(soft);
      sc.filter = `blur(${r / 2}px)`;
      sc.drawImage(mask, 0, 0, d.width, d.height);
      c.history.push();
      selection.restore(reshapeMask(soft, d, (sd) => 0.5 - sd));
      c.refreshChrome();
    },
  },

  { id: 'preferences.performance', label: 'Performance?', menu: ['Edit', 'Preferences'], reads: 'none', run: c => c.shell.performance() },
  ...(['undo', 'clipboard', 'histories', 'effects', 'mips', 'cells', 'all'] as const).map(category => ({
    id: `edit.purge.${category}`, label: ({ undo: 'Undo', clipboard: 'Clipboard', histories: 'Histories', effects: 'Effects', mips: 'Mips', cells: 'Crunch Cells', all: 'All' })[category], menu: ['Edit', 'Purge'], reads: 'none' as const, run: (c: CommandContext) => c.shell.purge(category),
  })),

  // View
  { id: 'view.fit', label: 'Fit on Screen', menu: ['View'], shortcut: 'Ctrl+0', reads: 'none', run: (c) => c.shell.setZoom('fit') },
  { id: 'view.actualPixels', label: '100%', menu: ['View'], shortcut: 'Ctrl+1', reads: 'none', run: (c) => c.shell.setZoom(1) },
  { id: 'view.zoom50', label: '50%', menu: ['View'], reads: 'none', run: (c) => c.shell.setZoom(0.5) },
  { id: 'view.zoom200', label: '200%', menu: ['View'], reads: 'none', run: (c) => c.shell.setZoom(2) },
  {
    // A debugging aid, kept across launches like the other performance flags.
    id: 'view.showRedrawRegions', label: () => `${flag('redrawOverlay') ? '✓ ' : ''}Show Redraw Regions`, menu: ['View'], separatorBefore: true, reads: 'none',
    run: (c) => { saveFlags({ ...storedFlags(), redrawOverlay: !flag('redrawOverlay') }); c.refreshChrome(); },
  },
  {
    id: 'view.showDevButtons', label: () => `${flag('devTools') ? '✓ ' : ''}Show Trace Buttons`, menu: ['View'], reads: 'none',
    run: (c) => { saveFlags({ ...storedFlags(), devTools: !flag('devTools') }); c.refreshChrome(); },
  },
  { id: 'view.zoomIn', label: 'Zoom In', menu: ['View'], shortcut: 'Ctrl+= / Ctrl++', reads: 'none', run: (c) => c.shell.zoomBy(1.25) },
  { id: 'view.zoomOut', label: 'Zoom Out', menu: ['View'], shortcut: 'Ctrl+-', reads: 'none', run: (c) => c.shell.zoomBy(0.8) },
  { id: 'view.clean', label: 'Clean Only', menu: ['View'], reads: 'none', run: (c) => c.shell.setView('clean') },
  { id: 'view.compressed', label: 'Compressed Only', menu: ['View'], reads: 'none', run: (c) => c.shell.setView('compressed') },
  {
    id: 'view.notebookMode',
    label: (c) => `${c.shell.isNotebookMode?.() ? '✓ ' : ''}Notebook View`,
    menu: ['View'],
    separatorBefore: true, reads: 'none',
    run: (c) => c.shell.toggleNotebookMode?.(),
  },

  // Page (Notebook)
  {
    id: 'page.add', label: 'Add Page', menu: ['Page'], reads: 'none',
    run: (c) => {
      c.history.pushNotebook('Add Page');
      c.store.addPage(c.store.activePageIndex);
      done(c, `Page ${c.store.activePageIndex + 1} of ${c.store.pageCount()}.`);
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.addSubpage', label: 'Add Subpage', menu: ['Page'], reads: 'none',
    run: (c) => {
      c.history.pushNotebook('Add Subpage');
      c.store.addSubpage(c.store.activePageIndex);
      done(c, `Subpage (${c.store.activePageIndex + 1} of ${c.store.pageCount()}).`);
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.indent', label: 'Make Subpage (Indent)', menu: ['Page'], reads: 'none',
    enabled: (c) => {
      const i = c.store.activePageIndex;
      const pages = c.store.pages;
      const target = pages[i];
      if (!target || c.store.pageDepth(i) >= 6) return 'Maximum subpage nesting depth reached.';
      const curParent = target.parentPageId ?? null;
      const topic = target.topicId ?? null;
      for (let j = i - 1; j >= 0; j--) {
        const cand = pages[j]!;
        if ((cand.topicId ?? null) !== topic) break;
        if ((cand.parentPageId ?? null) === curParent) return true;
      }
      return 'No previous sibling page at this level to nest under.';
    },
    run: (c) => {
      c.history.pushNotebook('Make Subpage');
      c.store.indentPage(c.store.activePageIndex);
      done(c, 'Nested page under its sibling.');
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.outdent', label: 'Move Out (Outdent)', menu: ['Page'], reads: 'none',
    enabled: (c) => Boolean(c.store.doc.parentPageId) || 'This page is already at the top level.',
    run: (c) => {
      c.history.pushNotebook('Outdent Page');
      c.store.outdentPage(c.store.activePageIndex);
      done(c, 'Moved page out one level.');
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.duplicate', label: 'Duplicate Page', menu: ['Page'], reads: 'none',
    run: (c) => {
      c.history.pushNotebook('Duplicate Page');
      c.store.duplicatePage(c.store.activePageIndex);
      done(c, `Duplicated page (${c.store.activePageIndex + 1} of ${c.store.pageCount()}).`);
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.delete', label: 'Delete Page', menu: ['Page'], reads: 'none',
    enabled: (c) => c.store.pageCount() > 1 || 'Cannot delete the only page.',
    run: (c) => {
      c.history.pushNotebook('Delete Page');
      c.store.deletePage(c.store.activePageIndex);
      done(c, `Page ${c.store.activePageIndex + 1} of ${c.store.pageCount()}.`);
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.moveUp', label: 'Move Page Up', menu: ['Page'], separatorBefore: true, reads: 'none',
    enabled: (c) => c.store.canMovePageStep(c.store.activePageIndex, -1) || 'No page above at this level.',
    run: (c) => {
      const i = c.store.activePageIndex;
      c.history.pushNotebook('Move Page Up');
      c.store.movePageStep(i, -1);
      done(c, `Moved to page ${c.store.activePageIndex + 1} of ${c.store.pageCount()}.`);
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.moveDown', label: 'Move Page Down', menu: ['Page'], reads: 'none',
    enabled: (c) => c.store.canMovePageStep(c.store.activePageIndex, 1) || 'No page below at this level.',
    run: (c) => {
      const i = c.store.activePageIndex;
      c.history.pushNotebook('Move Page Down');
      c.store.movePageStep(i, 1);
      done(c, `Moved to page ${c.store.activePageIndex + 1} of ${c.store.pageCount()}.`);
      c.shell.revealActivePage?.();
    },
  },
  {
    id: 'page.prev', label: 'Previous Page', menu: ['Page'], separatorBefore: true, reads: 'none',
    enabled: (c) => c.store.activePageIndex > 0 || 'Already on the first page.',
    run: (c) => {
      const target = c.store.activePageIndex - 1;
      if (c.shell.switchPage) c.shell.switchPage(target, true);
      else { c.store.setActivePage(target); done(c); }
    },
  },
  {
    id: 'page.next', label: 'Next Page', menu: ['Page'], reads: 'none',
    enabled: (c) => c.store.activePageIndex < c.store.pageCount() - 1 || 'Already on the last page.',
    run: (c) => {
      const target = c.store.activePageIndex + 1;
      if (c.shell.switchPage) c.shell.switchPage(target, true);
      else { c.store.setActivePage(target); done(c); }
    },
  },
  {
    id: 'page.newTopic', label: 'New Chapter', menu: ['Page'], separatorBefore: true, reads: 'none',
    run: (c) => {
      c.history.pushNotebook('New Chapter');
      const topic = c.store.addTopic();
      done(c, `Created chapter "${topic.name}".`);
    },
  },
  {
    id: 'page.moveToTopic', label: 'Move Page to Chapter…', menu: ['Page'], reads: 'none',
    run: (c) => c.shell.movePageToTopic?.(),
  },
  {
    id: 'page.deleteTopic', label: 'Delete Chapter', menu: ['Page'], reads: 'none',
    enabled: (c) => Boolean(c.store.doc.topicId) || 'This page is not in a chapter.',
    run: (c) => {
      const tid = c.store.doc.topicId;
      if (!tid) return;
      c.history.pushNotebook('Delete Chapter');
      c.store.deleteTopic(tid);
      done(c, 'Deleted chapter (pages kept).');
    },
  },
  {
    id: 'page.copyPageText', label: 'Copy Page Text', menu: ['Page', 'Copy Text'], separatorBefore: true, reads: 'none',
    run: (c) => c.shell.copyNotebookText?.('page'),
  },
  {
    id: 'page.copyTopicText', label: 'Copy Chapter Text', menu: ['Page', 'Copy Text'], reads: 'none',
    enabled: (c) => Boolean(c.store.doc.topicId) || 'This page is not in a chapter.',
    run: (c) => c.shell.copyNotebookText?.('topic', c.store.doc.topicId ?? undefined),
  },
  {
    id: 'page.copyNotebookText', label: 'Copy Notebook Text', menu: ['Page', 'Copy Text'], reads: 'none',
    run: (c) => c.shell.copyNotebookText?.('notebook'),
  },
  {
    id: 'page.copyChapterQuizPrompt', label: 'Copy Chapter as Quiz Prompt', menu: ['Page', 'Copy Text'], separatorBefore: true, reads: 'none',
    enabled: (c) => Boolean(c.store.doc.topicId) || 'This page is not in a chapter.',
    run: (c) => c.shell.copyChapterStudyPrompt?.('quiz', c.store.doc.topicId ?? undefined),
  },
  {
    id: 'page.copyChapterFlashcardsPrompt', label: 'Copy Chapter as Flashcards Prompt', menu: ['Page', 'Copy Text'], reads: 'none',
    enabled: (c) => Boolean(c.store.doc.topicId) || 'This page is not in a chapter.',
    run: (c) => c.shell.copyChapterStudyPrompt?.('flashcards', c.store.doc.topicId ?? undefined),
  },
];

/** Photoshop's keys for the adjustments, where the browser leaves them to the page. */
const ADJUST_KEYS: Readonly<Record<string, string>> = {
  curves: 'Ctrl+M', 'levels-io': 'Ctrl+L', 'hue-saturation': 'Ctrl+U', 'color-balance': 'Ctrl+B', 'black-white': 'Ctrl+Alt+Shift+B', invert: 'Ctrl+I',
};

export function registerBuiltinCommands(filters: readonly Filter[]): void {
  for (const c of COMMANDS) registerCommand(c);
  // Filter › Last Filter, PhotoCraft's filter.lastFilter: Ctrl+Alt+F runs it
  // again as it was; the settings version opens its dialog.
  registerCommand({
    id: 'filter.lastFilter',
    get label() { const l = lastFilter(); return l ? `Last Filter (${l.label})` : 'Last Filter'; },
    menu: ['Filter'], shortcut: 'Ctrl+Alt+F', reads: 'active',
    enabled: (c) => hasLayer(c) && lastFilter() !== null,
    run: (c) => c.shell.repeatFilter(false),
  });
  registerCommand({
    id: 'filter.lastFilterSettings', label: 'Last Filter Settings…', menu: ['Filter'], reads: 'active',
    enabled: (c) => hasLayer(c) && lastFilter() !== null,
    run: (c) => c.shell.repeatFilter(true),
  });
  // Filter menu: one item per filter, grouped as the filter panel groups them.
  for (const f of filters) {
    if (f.group === 'Adjust' && f.id !== 'blur') registerCommand({
      id: `layer.adjustment.${f.id}`,
      label: `${f.label}…`,
      menu: ['Layer', 'New Adjustment Layer'], reads: 'none',
      run: c => {
        c.history.push();
        c.store.addAdjustmentLayer(f.id);
        c.shell.showProperties();
        c.refreshChrome();
        c.refresh();
      },
    });
    // Colour adjustments live under Image › Adjustments, as in Photoshop; the
    // rest under Filter, by group. Each opens its dialog.
    registerCommand({
      id: `filter.${f.id}`,
      label: `${f.label}…`,
      menu: f.group === 'Adjust' ? ['Image', 'Adjustments'] : ['Filter', f.group],
      reads: f.group === 'Adjust' && f.id !== 'blur' ? 'none' : 'active',
      ...(ADJUST_KEYS[f.id] ? { shortcut: ADJUST_KEYS[f.id]! } : {}),
      enabled: hasLayer,
      run: (c) => c.shell.openFilter(f.id),
    });
  }
}
