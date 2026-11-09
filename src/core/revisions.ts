import type { DocState, Layer } from './types';
import { contentStamp } from './canvas';
import { maskRef, rasterRef } from './tiles/layer';
import { styleIsActive } from '../effects/style';

/**
 * Per-layer revisions, found rather than reported.
 *
 * Layers are written in place all over the code (`l.x = …` in tools, commands,
 * panels, history), so a revision bumped by each writer would be wrong
 * wherever one writer forgot. Instead `refresh` compares, once per call, every
 * field a picture can depend on with the copy it kept last time, and bumps the
 * layer's revision when any differs. A missed write is impossible by
 * construction; the cost is one flat pass of cheap comparisons per frame,
 * which replaces the many full passes (damage, plan, snapshots, keys) that
 * then only look at what changed.
 *
 * Revisions are global and monotonic, keyed by layer object: a copy made by
 * `snapshotLayer` (history, scenes) is a new object and so a new layer here,
 * which is the conservative answer.
 */

/** Fields [0, STRUCT) are structural: plan, clip bases, unit split, GPU support. */
const STRUCT = 13;
const FIELDS = 41;

interface Entry { f: unknown[]; rev: number; structRev: number }
const entries = new WeakMap<Layer, Entry>();
let serial = 0;
/** Last revision at which a group or adjustment changed at all: styled groups pad their members' reach. */
let nonPixelSerial = 0;
/** Last revision at which any layer changed structurally. */
let structSerial = 0;
const scratch: unknown[] = new Array(FIELDS);

function write(l: Layer, f: unknown[]): void {
  const raster = rasterRef(l), mask = maskRef(l), rs = contentStamp(raster), ms = mask ? contentStamp(mask) : null;
  const s = l.surface, m = l.maskSurface, fr = l.frame;
  f[0] = l.id; f[1] = l.kind; f[2] = l.parent ?? null; f[3] = l.clip === true; f[4] = l.passThrough !== false;
  f[5] = l.visible; f[6] = l.blend; f[7] = styleIsActive(l.styles); f[8] = l.opacity > 0; f[9] = l.opacity < 1;
  f[10] = l.maskEnabled; f[11] = l.adjustment ?? null; f[12] = l.adjustment ? JSON.stringify(l.adjustment) : null;
  f[13] = l.opacity; f[14] = l.x; f[15] = l.y; f[16] = l.scaleX; f[17] = l.scaleY; f[18] = l.rotation; f[19] = l.styles ?? null;
  f[20] = raster; f[21] = rs.id; f[22] = rs.dx; f[23] = rs.dy; f[24] = rs.bounds;
  f[25] = mask; f[26] = ms?.id ?? 0; f[27] = ms?.dx ?? 0; f[28] = ms?.dy ?? 0; f[29] = ms?.bounds ?? null;
  f[30] = s ?? null; f[31] = s?.tilesVersion ?? 0; f[32] = s?.readyVersion ?? 0;
  f[33] = m ?? null; f[34] = m?.tilesVersion ?? 0; f[35] = m?.readyVersion ?? 0;
  f[36] = fr?.x; f[37] = fr?.y; f[38] = fr?.w; f[39] = fr?.h;
  // The legacy uniform scale, which scaleXOf/scaleYOf fall back to.
  f[40] = (l as { scale?: number }).scale;
}

/**
 * The layers a drag writes, while it runs. A frame's revision walk then reads
 * only those (and any layer it has never seen): every other layer is what it
 * was when the drag began, and the first walk after the drag ends catches
 * anything else. Scoped by the layer list itself, so a reloaded document is
 * never covered by a stale scope.
 */
let scope: { layers: readonly Layer[]; only: Set<Layer> } | null = null;

/** `layers` is the document's list; `only` the layers the gesture writes. */
export function beginRevisionScope(layers: readonly Layer[], only: readonly Layer[]): void {
  scope = { layers, only: new Set(only) };
}
export function extendRevisionScope(only: readonly Layer[]): void {
  if (scope) for (const l of only) scope.only.add(l);
}
export function endRevisionScope(): void {
  scope = null;
}

/** Bring every layer's revision up to date with its fields. */
export function refreshRevisions(layers: readonly Layer[]): void {
  // Scoped: only the gesture's layers. A copy an Alt-drag makes joins the
  // scope through extendRevisionScope(); the rest cannot have changed without
  // the caller that did it ending the scope, and the first walk after it ends
  // is a full one.
  const scoped = scope && scope.layers === layers ? [...scope.only] : layers;
  for (const l of scoped) {
    const e = entries.get(l);
    if (!e) {
      const f: unknown[] = new Array(FIELDS); write(l, f);
      const rev = ++serial; entries.set(l, { f, rev, structRev: rev }); structSerial = rev;
      if (l.kind === 'group' || l.kind === 'adjustment') nonPixelSerial = rev;
      continue;
    }
    write(l, scratch);
    const f = e.f;
    let i = 0;
    while (i < FIELDS && f[i] === scratch[i]) i++;
    if (i === FIELDS) continue;
    const rev = ++serial;
    e.rev = rev;
    // The first differing field decides structure: earlier ones were equal.
    if (i < STRUCT) { e.structRev = rev; structSerial = rev; }
    if (l.kind === 'group' || l.kind === 'adjustment') nonPixelSerial = rev;
    for (; i < FIELDS; i++) f[i] = scratch[i];
  }
}

/** A layer's revision as of the last refresh; 0 when never refreshed. */
export function layerRev(l: Layer): number { return entries.get(l)?.rev ?? 0; }

let freshToken = -1;
let freshLayers: readonly Layer[] | null = null;
/**
 * True when `token` was computed for exactly this layer list and no refresh
 * has run since: a second walk of every layer would find the revisions the
 * first one already wrote. The engine snapshot asked for the token the view
 * just computed, and walked all 4,096 layers again each frame of a drag.
 */
export function revisionsFresh(layers: readonly Layer[], token: number): boolean {
  return token === freshToken && layers === freshLayers;
}

/** The serials the caches key on, as of the last refresh. */
export function revisionSerials(): { struct: number; nonPixel: number } {
  return { struct: structSerial, nonPixel: nonPixelSerial };
}

interface DocRecord { layers: Layer[]; revs: number[]; token: number }
const docs = new WeakMap<object, DocRecord>();
let tokens = 0;

/**
 * One number that changes exactly when the document's layers changed: a field
 * of any layer, a layer added, removed or moved. Equal tokens mean the same
 * layers, in the same order, with the same fields.
 *
 * `slot` is what the token is remembered by: the document itself, or a stable
 * object for a caller that rebuilds its document every frame from the same
 * layers (the lifted scene), so equal layers still give an equal token.
 */
export function docToken(doc: DocState, slot: object = doc): number {
  const layers = doc.layers;
  refreshRevisions(layers);
  let r = docs.get(slot);
  if (!r) { r = { layers: [...layers], revs: layers.map(layerRev), token: ++tokens }; docs.set(slot, r); return r.token; }
  let same = r.layers.length === layers.length;
  if (same) for (let i = 0; i < layers.length; i++) {
    const l = layers[i]!;
    if (r.layers[i] !== l || r.revs[i] !== layerRev(l)) { same = false; break; }
  }
  if (same) { freshToken = r.token; freshLayers = layers; return r.token; }
  r.layers = [...layers]; r.revs = layers.map(layerRev); r.token = ++tokens;
  freshToken = r.token; freshLayers = layers;
  return r.token;
}
