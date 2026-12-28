import { ctx2d, hexToRgb, measureBounds, newCanvas } from '../core/canvas';
import { flag } from '../core/flags';
import { isShown } from '../core/layerTree';
import { intersect, rect, union, type Rect } from '../core/rect';
import { scaleSurface } from '../core/selectionTiles';
import { maxDocumentSide } from '../core/store';
import { attachSurface, forgetLayerShape, rasterRef } from '../core/tiles/layer';
import { surfaceExtent, turnTiles, type QuarterTurn } from '../core/tiles/ops';
import { rgbaWord, TiledSurface } from '../core/tiles/surface';
import { boundsOf, matrixOf, placementOf, rotationOf, scaleXOf, scaleYOf, type Affine } from '../core/transform';
import { compose, invert, placementFrom } from '../core/turn';
import type { DocArrow, DocState, Layer, ParamValues } from '../core/types';
import { styleIsActive } from '../effects/style';
import { proxyOf } from '../filters/tiled';
import type { Command, CommandContext } from './types';

/*
 * Commands that change the shape of the whole picture: Image Rotation, Image
 * Size, Canvas Size, Trim and Reveal All, and the solid fill layer.
 */

function done(c: CommandContext, text: string): void {
  c.store.emit(); c.refreshChrome(); c.refresh(false); c.status(text);
}

/** Notes, counts and arrows carried along by a map of the whole document. */
export function mapMarks(doc: DocState, m: Affine): void {
  const at = (p: { x: number; y: number }): { x: number; y: number } => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] });
  // Bends and label offsets are measured from the middle of the arrow: a direction, not a place.
  const along = (p: { x: number; y: number }): { x: number; y: number } => ({ x: m[0] * p.x + m[2] * p.y, y: m[1] * p.x + m[3] * p.y });
  // An anchor is a place on the attached layer's box, 0..1 across it.
  const anchor = (p: { x: number; y: number }): { x: number; y: number } => {
    const q = along({ x: p.x - 0.5, y: p.y - 0.5 }), kx = Math.abs(m[0]) + Math.abs(m[2]), ky = Math.abs(m[1]) + Math.abs(m[3]);
    return { x: q.x / kx + 0.5, y: q.y / ky + 0.5 };
  };
  if (doc.annotations) doc.annotations = doc.annotations.map((a) => ({ ...a, ...at(a) }));
  if (doc.arrows?.length) doc.arrows = doc.arrows.map((a): DocArrow => {
    const end = (e: DocArrow['from']): DocArrow['from'] => ({ ...e, ...at(e), ...(e.anchor ? { anchor: anchor(e.anchor) } : {}) });
    return { ...a, from: end(a.from), to: end(a.to),
      ...(a.waypoints ? { waypoints: a.waypoints.map(along) } : {}), ...(a.labelOffset ? { labelOffset: along(a.labelOffset) } : {}) };
  });
}

/** Clockwise quarter turns of a `w × h` picture: where a pixel's corner goes. */
function quarter(q: QuarterTurn, w: number, h: number): Affine {
  return q === 1 ? [0, 1, -1, 0, h, 0] : q === 2 ? [-1, 0, 0, -1, w, h] : [0, -1, 1, 0, 0, w];
}

function turnedCanvas(src: HTMLCanvasElement, q: QuarterTurn): HTMLCanvasElement {
  const out = q === 2 ? newCanvas(src.width, src.height) : newCanvas(src.height, src.width), c = ctx2d(out), m = quarter(q, src.width, src.height);
  c.imageSmoothingEnabled = false;
  c.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
  c.drawImage(src, 0, 0);
  return out;
}

const whole = (v: number): number => (Math.abs(v - Math.round(v)) < 1e-6 ? Math.round(v) : v);
function place(l: Layer, p: { x: number; y: number; scaleX: number; scaleY: number; rotation: number }): void {
  l.x = whole(p.x); l.y = whole(p.y); l.scaleX = p.scaleX; l.scaleY = p.scaleY; l.rotation = p.rotation;
  forgetLayerShape(l);
}

/**
 * Layers a change of the whole picture only has to lay out afresh: an empty
 * one starts over at the corner, so what is painted next is painted at the
 * picture's own resolution, and a flat sheet over the whole canvas (a
 * background, an unpainted adjustment) becomes one of the new size.
 */
function relay(l: Layer, before: { width: number; height: number }, width: number, height: number): boolean {
  const s = l.surface, m = l.maskSurface;
  if (!s || l.text) return false;
  s.flushRaster(); m?.flushRaster();
  const identity = (): void => place(l, { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 });
  if (l.kind === 'paint' && !m && !s.bounds()) { l.surface = new TiledSurface(1, 1); l.frame = undefined; identity(); return true; }
  const covers = (t: TiledSurface): boolean => t.tiles.size === 0 && t.width === before.width && t.height === before.height;
  if (l.x || l.y || scaleXOf(l) !== 1 || scaleYOf(l) !== 1 || rotationOf(l) || m && !covers(m)) return false;
  if (l.kind === 'group' ? !m : !s.fill || !covers(s)) return false;
  if (l.kind !== 'group') l.surface = new TiledSurface(width, height, s.fill);
  if (m) l.maskSurface = new TiledSurface(width, height, m.fill);
  return true;
}

/**
 * The whole picture turned by quarter turns. Pixels are turned exactly, so
 * every layer stays unrotated and paintable. Live text is turned as a layer
 * instead, which keeps it editable; text with live effects cannot be, and
 * becomes pixels.
 */
async function rotateCanvas(c: CommandContext, q: QuarterTurn, label: string): Promise<void> {
  const s = c.store, doc = s.doc, version = c.history.version;
  const live = (): boolean => s.doc === doc && c.history.version === version;
  const made: { l: Layer; surface?: TiledSurface; mask?: TiledSurface; canvas?: HTMLCanvasElement; maskCanvas?: HTMLCanvasElement | null; w: number; h: number }[] = [];
  for (const l of doc.layers) {
    if (l.text && !styleIsActive(l.styles)) continue;
    if (l.surface) {
      const before = l.surface, beforeMask = l.maskSurface, sized = l.kind === 'group' ? beforeMask ?? before : before;
      const surface = await turnTiles(before, q), mask = beforeMask && await turnTiles(beforeMask, q);
      if (!live() || l.surface !== before || l.maskSurface !== beforeMask) { c.status('Rotation cancelled: the document changed meanwhile.'); return; }
      made.push({ l, surface, ...(mask ? { mask } : {}), w: sized.width, h: sized.height });
    } else {
      s.uncrop(l);
      const sized = l.kind === 'group' ? l.mask ?? l.canvas : l.canvas;
      made.push({ l, canvas: turnedCanvas(l.canvas, q), maskCanvas: l.mask && turnedCanvas(l.mask, q), w: sized.width, h: sized.height });
    }
  }
  c.history.push(label);
  const { width: W, height: H } = doc, turn = quarter(q, W, H), turned = new Set(made.map((m) => m.l));
  const laid = new Set(doc.layers.filter((l) => relay(l, { width: W, height: H }, q === 2 ? W : H, q === 2 ? H : W)));
  let rasterized = 0;
  for (const l of doc.layers) if (!turned.has(l)) {
    const p = placementOf(l), to = placementFrom(compose(turn, matrixOf(p)), p.scaleX);
    if (to) place(l, to);
  }
  for (const m of made) {
    const { l } = m, p = placementOf(l);
    if (laid.has(l)) continue;
    if (l.solidFill) { l.x = 0; l.y = 0; continue; }
    if (l.text) { delete l.text; rasterized++; }
    // What the turn does to the plane, less what was done to its pixels.
    const to = placementFrom(compose(compose(turn, matrixOf(p)), invert(quarter(q, m.w, m.h))!), q === 2 ? p.scaleX : p.scaleY);
    if (m.surface) { l.surface = m.surface; if (m.mask) l.maskSurface = m.mask; }
    else if (m.canvas) { l.canvas = m.canvas; if (m.maskCanvas) l.mask = m.maskCanvas; }
    if (to) place(l, to);
  }
  if (q !== 2) { doc.width = H; doc.height = W; }
  mapMarks(doc, turn);
  const sel = s.selection.mask;
  if (sel) s.selection.restore(turnedCanvas(sel, q));
  else s.selection.reshape((tiles) => turnTiles(tiles, q));
  done(c, `${label}: ${doc.width} × ${doc.height} px.${rasterized ? ` ${rasterized} text layer${rasterized > 1 ? 's' : ''} with effects became pixels.` : ''}`);
}

// ------------------------------------------------------------------- sizes

/** Every layer scaled with the document. Pixels are kept as they are unless `shrink`, which redraws those now shown smaller. */
async function resizeImage(c: CommandContext, width: number, height: number, shrink: boolean): Promise<void> {
  const s = c.store, doc = s.doc, version = c.history.version, kx = width / doc.width, ky = height / doc.height;
  const smaller = new Map<Layer, { canvas: HTMLCanvasElement; mask: HTMLCanvasElement | null; from: Layer['surface']; w: number; h: number }>();
  if (shrink) for (const l of doc.layers) {
    // Effects are sized in the layer's pixels, and text is drawn from its own settings: those keep what they have.
    const src = l.surface;
    if (!src || l.kind === 'group' || l.kind === 'adjustment' || l.text || styleIsActive(l.styles) || rotationOf(l) !== 0) continue;
    const k = Math.max(Math.abs(scaleXOf(l)) * kx, Math.abs(scaleYOf(l)) * ky), w = Math.round(src.width * k), h = Math.round(src.height * k);
    if (k > 0.99 || w < 1 || h < 1 || Math.max(w, h) > 16384) continue;
    const mask = l.maskSurface;
    if (mask && (mask.width !== src.width || mask.height !== src.height)) continue;
    const small = await proxyOf(src, w * h), smallMask = mask ? await proxyOf(mask, w * h) : null;
    if (s.doc !== doc || c.history.version !== version || l.surface !== src || l.maskSurface !== mask) { c.status('Image Size cancelled: the document changed meanwhile.'); return; }
    smaller.set(l, { canvas: small.canvas, mask: smallMask?.canvas ?? null, from: src, w: src.width, h: src.height });
  }
  c.history.push('Image Size');
  for (const l of doc.layers) {
    if (relay(l, { width: doc.width, height: doc.height }, width, height)) continue;
    const p = placementOf(l);
    let to = placementFrom(compose([kx, 0, 0, ky, 0, 0], matrixOf(p)), p.scaleX);
    if (!to) {
      // Unequal scales would shear a turned layer: it takes their mean, about its own middle.
      const k = Math.sqrt(kx * ky), b = boundsOf(p, 0, 0, rasterRef(l).width, rasterRef(l).height), mx = b.x + b.w / 2, my = b.y + b.h / 2;
      to = { x: mx * kx + (p.x - mx) * k, y: my * ky + (p.y - my) * k, scaleX: p.scaleX * k, scaleY: p.scaleY * k, rotation: p.rotation };
    }
    const small = smaller.get(l);
    if (small) {
      to.scaleX *= small.w / small.canvas.width; to.scaleY *= small.h / small.canvas.height;
      for (const k of ['scaleX', 'scaleY'] as const) if (Math.abs(Math.abs(to[k]) - 1) < 1e-9) to[k] = Math.sign(to[k]);
      l.surface = TiledSurface.fromCanvas(small.canvas);
      if (small.mask) l.maskSurface = TiledSurface.fromCanvas(small.mask);
      l.frame = undefined;
    }
    if (l.solidFill) { l.x = 0; l.y = 0; } else place(l, to);
  }
  doc.width = width; doc.height = height;
  mapMarks(doc, [kx, 0, 0, ky, 0, 0]);
  const sel = s.selection.mask;
  if (sel) {
    const next = newCanvas(width, height), n = ctx2d(next);
    n.imageSmoothingQuality = 'high'; n.drawImage(sel, 0, 0, width, height);
    s.selection.restore(next);
  } else if (s.selection.tiled) {
    s.selection.reshape((tiles) => scaleSurface(tiles, width, height));
  } else if (!s.selection.empty) s.selection.clear();
  done(c, `Image resized to ${width} × ${height} px.`);
}

async function imageSize(c: CommandContext): Promise<void> {
  const { width: W, height: H } = c.store.doc, max = maxDocumentSide(), doc = c.store.doc;
  const side = (n: number): number => Math.max(1, Math.min(max, Math.round(n)));
  const v = await c.askForm('Image Size', [
    { kind: 'range', key: 'width', label: 'Width', min: 1, max, default: W, unit: 'px' },
    { kind: 'range', key: 'height', label: 'Height', min: 1, max, default: H, unit: 'px' },
    { kind: 'range', key: 'percent', label: 'Scale', min: 0.1, max: 10000, default: 100, unit: '%' },
    { kind: 'toggle', key: 'link', label: 'Keep proportions', default: true },
    { kind: 'toggle', key: 'shrink', label: 'Shrink the layers’ own pixels (saves memory)', default: false },
  ], {
    linked: (key, now): ParamValues | undefined => {
      const w = Number(now['width']), h = Number(now['height']);
      if (key === 'percent') { const k = Number(now['percent']) / 100; return { width: side(W * k), height: side(H * k) }; }
      if (key === 'width') return { percent: Math.round(w / W * 10000) / 100, ...(now['link'] ? { height: side(H * w / W) } : {}) };
      if (key === 'height' && now['link']) return { percent: Math.round(h / H * 10000) / 100, width: side(W * h / H) };
      if (key === 'link' && now['link']) return { height: side(H * w / W) };
      return undefined;
    },
    note: (now) => `${W} × ${H} px now, ${side(Number(now['width']))} × ${side(Number(now['height']))} px after. ${now['shrink']
      ? 'Layers shown smaller are redrawn at that size; only Undo brings the detail back.' : 'Layers keep their full detail and are only shown at the new size.'}`,
  });
  if (!v || c.store.doc !== doc) return;
  const w = side(Number(v['width'])), h = side(Number(v['height']));
  if (w === W && h === H) { c.status('The image already has that size.'); return; }
  await resizeImage(c, w, h, Boolean(v['shrink']));
}

async function canvasSize(c: CommandContext): Promise<void> {
  const doc = c.store.doc, { width: W, height: H } = doc, max = maxDocumentSide();
  const v = await c.askForm('Canvas Size', [
    { kind: 'range', key: 'width', label: 'Width', min: 1, max, default: W, unit: 'px' },
    { kind: 'range', key: 'height', label: 'Height', min: 1, max, default: H, unit: 'px' },
    { kind: 'choice', key: 'anchor', label: 'Keep in place', default: '1,1', options: [
      { value: '1,1', label: 'Centre' }, { value: '0,0', label: 'Top left' }, { value: '1,0', label: 'Top' }, { value: '2,0', label: 'Top right' },
      { value: '0,1', label: 'Left' }, { value: '2,1', label: 'Right' }, { value: '0,2', label: 'Bottom left' }, { value: '1,2', label: 'Bottom' }, { value: '2,2', label: 'Bottom right' },
    ] },
  ], { note: () => `${W} × ${H} px now. Nothing is cut away: what falls outside comes back if the canvas grows again.` });
  if (!v || c.store.doc !== doc) return;
  const width = Math.round(Number(v['width'])), height = Math.round(Number(v['height'])), [ax, ay] = String(v['anchor']).split(',').map(Number) as [number, number];
  reframe(c, 'Canvas Size', rect(Math.round((W - width) * ax / 2), Math.round((H - height) * ay / 2), width, height), 'The canvas already has that size.');
}

function reframe(c: CommandContext, label: string, r: Rect, same: string): void {
  const frame = { x: r.x, y: r.y, width: r.w, height: r.h };
  if (!c.store.cropChanges(frame)) { c.status(same); return; }
  c.history.push(label);
  c.store.cropDocument(frame);
  done(c, `${label}: ${c.store.doc.width} × ${c.store.doc.height} px.`);
}

/** The box around what the shown layers hold. Effects and masks are not looked at. */
async function shownExtent(c: CommandContext): Promise<Rect | null> {
  const doc = c.store.doc;
  let box: Rect | null = null;
  for (const l of [...doc.layers]) {
    if (l.kind === 'group' || l.kind === 'adjustment' || !isShown(doc, l)) continue;
    const b = l.solidFill ? rect(0, 0, doc.width, doc.height) : l.surface ? await surfaceExtent(l.surface) : measureBounds(l.canvas);
    if (!b) continue;
    const at = l.solidFill ? b : boundsOf(placementOf(l), b.x, b.y, b.w, b.h);
    box = box ? union(box, at) : at;
  }
  if (!box) return null;
  const x = Math.floor(box.x + 1e-6), y = Math.floor(box.y + 1e-6);
  return rect(x, y, Math.ceil(box.x + box.w - 1e-6) - x, Math.ceil(box.y + box.h - 1e-6) - y);
}

async function trim(c: CommandContext, reveal: boolean): Promise<void> {
  const doc = c.store.doc, version = c.history.version, box = await shownExtent(c);
  if (c.store.doc !== doc || c.history.version !== version) return;
  const page = rect(0, 0, doc.width, doc.height), to = box && (reveal ? union(box, page) : intersect(box, page));
  if (!to) { c.status('There is nothing on the shown layers.'); return; }
  const max = maxDocumentSide();
  if (to.w > max || to.h > max) { c.status(`Showing everything needs ${to.w} × ${to.h} px; the limit is ${max} px a side.`); return; }
  reframe(c, reveal ? 'Reveal All' : 'Trim', to, reveal ? 'Everything is already inside the canvas.' : 'There are no empty edges to trim.');
}

async function solidLayer(c: CommandContext): Promise<void> {
  const doc = c.store.doc;
  const v = await c.askForm('Solid Color', [{ kind: 'color', key: 'color', label: 'Colour', default: c.brushSettings.color }]);
  if (!v || c.store.doc !== doc) return;
  const hex = String(v['color']), [r, g, b] = hexToRgb(hex);
  c.history.push('Solid Color');
  const l = c.store.addPaintLayer();
  l.name = 'Solid Color';
  if (flag('tiles')) attachSurface(l, new TiledSurface(doc.width, doc.height, rgbaWord([r, g, b, 255])));
  else l.solidFill = hex;
  if (!c.store.selection.empty) c.store.selectionToMask(l);
  done(c, 'Solid colour layer added.');
}

export const IMAGE_GEOMETRY_COMMANDS: readonly Command[] = [
  { id: 'image.imageRotation.rotate180', label: 'Rotate Canvas 180°', menu: ['Image'], tileNative: true, reads: 'document', run: (c) => rotateCanvas(c, 2, 'Rotate Canvas 180°') },
  { id: 'image.imageRotation.rotate90cw', label: 'Rotate Canvas 90° Clockwise', menu: ['Image'], tileNative: true, reads: 'document', run: (c) => rotateCanvas(c, 1, 'Rotate Canvas 90° CW') },
  { id: 'image.imageRotation.rotate90ccw', label: 'Rotate Canvas 90° Counter Clockwise', menu: ['Image'], tileNative: true, reads: 'document', run: (c) => rotateCanvas(c, 3, 'Rotate Canvas 90° CCW') },
  { id: 'image.imageSize', label: 'Image Size…', menu: ['Image'], shortcut: 'Ctrl+Alt+I', tileNative: true, reads: 'none', run: imageSize },
  { id: 'image.canvasSize', label: 'Canvas Size…', menu: ['Image'], shortcut: 'Ctrl+Alt+C', tileNative: true, reads: 'none', run: canvasSize },
  { id: 'image.trim', label: 'Trim Empty Edges', menu: ['Image'], tileNative: true, reads: 'none', run: (c) => trim(c, false) },
  { id: 'image.revealAll', label: 'Reveal All', menu: ['Image'], tileNative: true, reads: 'none', run: (c) => trim(c, true) },
  { id: 'layer.newFillLayer.solidColor', label: 'Solid Color…', menu: ['Layer', 'New Fill Layer'], reads: 'none', run: solidLayer },
];
