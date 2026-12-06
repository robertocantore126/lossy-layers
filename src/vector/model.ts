/**
 * The vector document: a list of shapes on an artboard, saved as SVG.
 *
 * Every item keeps its own geometry in local coordinates plus one affine
 * matrix `m` that places it on the artboard, the way an SVG element carries a
 * `transform`. Moving, scaling and rotating only rewrite `m`, so the geometry
 * the person drew survives every transform untouched and node editing keeps
 * working afterwards.
 *
 * Items are immutable: a change makes a new object. The renderer reuses an
 * element while its item is the same object, and undo is a list of item
 * arrays that share every item nobody touched.
 */
import type {
  ArrowAnchor, ArrowHead, ArrowLineStyle, ConnectorStyle, TextRun, TextShapeData,
} from '../core/types';
import {
  arrowColor, arrowHeads, arrowWidth, computeArrowRoute, headLen, headShape,
  type ArrowRect, type ArrowRoute,
} from '../core/arrows';
import { layoutText, textMarkup } from './textLayout';

/** An SVG matrix: [a, b, c, d, e, f]. */
export type Mat = readonly [number, number, number, number, number, number];

export const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];

export interface Pt { x: number; y: number }

/**
 * One anchor of a path, with its two Bezier handles in the same local space.
 * A handle equal to its anchor is a corner on that side.
 */
export interface PathNode {
  x: number; y: number;
  ix: number; iy: number;
  ox: number; oy: number;
}

export interface SubPath { nodes: PathNode[]; closed: boolean }

interface Base {
  id: string;
  name: string;
  hidden?: boolean;
  locked?: boolean;
  m: Mat;
  /** CSS colour, or null for none. */
  fill: string | null;
  stroke: string | null;
  strokeWidth: number;
  opacity: number;
  /** Line ends and corners; unset = round, as everything drawn here. Imports keep their file's. */
  cap?: 'butt' | 'round' | 'square';
  join?: 'miter' | 'round' | 'bevel';
}

export interface PathItem extends Base { kind: 'path'; paths: SubPath[] }
export interface RectItem extends Base { kind: 'rect'; x: number; y: number; w: number; h: number; r: number }
export interface EllipseItem extends Base { kind: 'ellipse'; cx: number; cy: number; rx: number; ry: number }
export interface LineItem extends Base { kind: 'line'; x1: number; y1: number; x2: number; y2: number; arrowStart: boolean; arrowEnd: boolean }
/**
 * Text, as the pixel Text tool keeps it: `text` is the plain content; `runs`
 * (only when something is formatted) carry bold, italic, underline, colour,
 * size, bullets and paragraph gaps. A `boxWidth` makes it a paragraph box
 * that wraps; without one it is point text. (x, y) is the top left of the box.
 */
export interface TextItem extends Base {
  kind: 'text'; x: number; y: number; text: string; size: number; font: string; bold: boolean; italic: boolean;
  runs?: TextRun[]; boxWidth?: number | null; boxHeight?: number | null; align?: 'left' | 'center' | 'right'; lineHeight?: number; letterSpacing?: number;
  shape?: TextShapeData;
}
export interface VArrowEndpoint {
  itemId?: string;
  anchor?: ArrowAnchor;
  x: number;
  y: number;
}
export interface ArrowItem extends Base {
  kind: 'arrow';
  from: VArrowEndpoint;
  to: VArrowEndpoint;
  connector?: ConnectorStyle;
  lineStyle?: ArrowLineStyle;
  startArrow?: ArrowHead;
  endArrow?: ArrowHead;
  label?: string;
  waypoints?: ArrowAnchor[];
  labelOffset?: ArrowAnchor;
}
export interface ImageItem extends Base { kind: 'image'; x: number; y: number; w: number; h: number; href: string }
/** An element of an imported SVG this editor cannot take apart, kept verbatim. */
export interface RawItem extends Base { kind: 'raw'; markup: string }

export type VItem = PathItem | RectItem | EllipseItem | LineItem | TextItem | ArrowItem | ImageItem | RawItem;

export interface VectorDoc {
  width: number;
  height: number;
  /** Artboard colour, or null for transparent. */
  background: string | null;
  items: VItem[];
}

export const FONTS = ['DejaVu Sans', 'Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Comic Sans MS'];

let seq = 0;
export function newId(): string {
  seq++;
  return `v${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

// ------------------------------------------------------------------ matrices

export function mul(p: Mat, q: Mat): Mat {
  return [
    p[0] * q[0] + p[2] * q[1], p[1] * q[0] + p[3] * q[1],
    p[0] * q[2] + p[2] * q[3], p[1] * q[2] + p[3] * q[3],
    p[0] * q[4] + p[2] * q[5] + p[4], p[1] * q[4] + p[3] * q[5] + p[5],
  ];
}

export function invert(m: Mat): Mat {
  const det = m[0] * m[3] - m[1] * m[2] || 1e-12;
  return [
    m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

export function apply(m: Mat, p: Pt): Pt {
  return { x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] };
}

export const translate = (x: number, y: number): Mat => [1, 0, 0, 1, x, y];
export const scaleAbout = (sx: number, sy: number, ax: number, ay: number): Mat => [sx, 0, 0, sy, ax - sx * ax, ay - sy * ay];
export function rotateAbout(rad: number, ax: number, ay: number): Mat {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [c, s, -s, c, ax - c * ax + s * ay, ay - s * ax - c * ay];
}

const isIdentity = (m: Mat): boolean => m.every((v, i) => Math.abs(v - IDENTITY[i]!) < 1e-9);

// ---------------------------------------------------------------------- boxes

export interface Box { x: number; y: number; w: number; h: number }

export function union(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The axis-aligned box around a local box once `m` has placed it. */
export function placeBox(m: Mat, b: Box): Box {
  const pts = [apply(m, { x: b.x, y: b.y }), apply(m, { x: b.x + b.w, y: b.y }), apply(m, { x: b.x, y: b.y + b.h }), apply(m, { x: b.x + b.w, y: b.y + b.h })];
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

// ---------------------------------------------------------------- path data

const n = (v: number): string => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

const isCorner = (ax: number, ay: number, hx: number, hy: number): boolean => Math.abs(ax - hx) < 1e-9 && Math.abs(ay - hy) < 1e-9;

export function pathData(paths: readonly SubPath[]): string {
  const out: string[] = [];
  for (const sp of paths) {
    const ns = sp.nodes;
    if (!ns.length) continue;
    out.push(`M${n(ns[0]!.x)} ${n(ns[0]!.y)}`);
    const seg = (a: PathNode, b: PathNode): void => {
      if (isCorner(a.x, a.y, a.ox, a.oy) && isCorner(b.x, b.y, b.ix, b.iy)) out.push(`L${n(b.x)} ${n(b.y)}`);
      else out.push(`C${n(a.ox)} ${n(a.oy)} ${n(b.ix)} ${n(b.iy)} ${n(b.x)} ${n(b.y)}`);
    };
    for (let i = 1; i < ns.length; i++) seg(ns[i - 1]!, ns[i]!);
    if (sp.closed && ns.length > 1) {
      const last = ns[ns.length - 1]!, first = ns[0]!;
      if (!(isCorner(last.x, last.y, last.ox, last.oy) && isCorner(first.x, first.y, first.ix, first.iy))) seg(last, first);
      out.push('Z');
    }
  }
  return out.join('');
}

export const corner = (x: number, y: number): PathNode => ({ x, y, ix: x, iy: y, ox: x, oy: y });

/**
 * A freehand stroke as a few smooth Bezier anchors: Ramer-Douglas-Peucker
 * drops the points within `tolerance` of the line through their neighbours,
 * then Catmull-Rom handles run the curve through the ones left.
 */
export function smoothPath(points: readonly Pt[], tolerance: number): PathNode[] {
  if (points.length < 2) return points.map((p) => corner(p.x, p.y));
  const keep = new Uint8Array(points.length);
  keep[0] = 1; keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const pa = points[a]!, pb = points[b]!;
    const dx = pb.x - pa.x, dy = pb.y - pa.y, len = Math.hypot(dx, dy) || 1e-9;
    let worst = -1, at = -1;
    for (let i = a + 1; i < b; i++) {
      const p = points[i]!;
      const d = Math.abs((p.x - pa.x) * dy - (p.y - pa.y) * dx) / len;
      if (d > worst) { worst = d; at = i; }
    }
    if (worst > tolerance && at > 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  const pts = points.filter((_, i) => keep[i]);
  const nodes: PathNode[] = pts.map((p) => corner(p.x, p.y));
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)]!, next = pts[Math.min(pts.length - 1, i + 1)]!;
    const tx = (next.x - prev.x) / 6, ty = (next.y - prev.y) / 6;
    const node = nodes[i]!;
    if (i > 0) { node.ix = node.x - tx; node.iy = node.y - ty; }
    if (i < pts.length - 1) { node.ox = node.x + tx; node.oy = node.y + ty; }
  }
  return nodes;
}

/** Rectangle, ellipse and line as a path, for node editing. Keeps `m` and the style. */
export function toPath(item: VItem): PathItem | null {
  const base = { id: item.id, name: item.name, hidden: item.hidden, locked: item.locked, m: item.m, fill: item.fill, stroke: item.stroke, strokeWidth: item.strokeWidth, opacity: item.opacity, cap: item.cap, join: item.join };
  if (item.kind === 'path') return item;
  if (item.kind === 'line') {
    return { ...base, kind: 'path', paths: [{ nodes: [corner(item.x1, item.y1), corner(item.x2, item.y2)], closed: false }] };
  }
  if (item.kind === 'rect') {
    const { x, y, w, h } = item;
    const r = Math.max(0, Math.min(item.r, w / 2, h / 2));
    if (r <= 0) return { ...base, kind: 'path', paths: [{ nodes: [corner(x, y), corner(x + w, y), corner(x + w, y + h), corner(x, y + h)], closed: true }] };
    const k = r * 0.5523;
    const nd = (px: number, py: number, ix: number, iy: number, ox: number, oy: number): PathNode => ({ x: px, y: py, ix, iy, ox, oy });
    return {
      ...base, kind: 'path', paths: [{
        closed: true, nodes: [
          nd(x + r, y, x + r - k, y, x + r, y), nd(x + w - r, y, x + w - r, y, x + w - r + k, y),
          nd(x + w, y + r, x + w, y + r - k, x + w, y + r), nd(x + w, y + h - r, x + w, y + h - r, x + w, y + h - r + k),
          nd(x + w - r, y + h, x + w - r + k, y + h, x + w - r, y + h), nd(x + r, y + h, x + r, y + h, x + r - k, y + h),
          nd(x, y + h - r, x, y + h - r + k, x, y + h - r), nd(x, y + r, x, y + r, x, y + r - k),
        ],
      }],
    };
  }
  if (item.kind === 'ellipse') {
    const { cx, cy, rx, ry } = item;
    const kx = rx * 0.5523, ky = ry * 0.5523;
    return {
      ...base, kind: 'path', paths: [{
        closed: true, nodes: [
          { x: cx, y: cy - ry, ix: cx - kx, iy: cy - ry, ox: cx + kx, oy: cy - ry },
          { x: cx + rx, y: cy, ix: cx + rx, iy: cy - ky, ox: cx + rx, oy: cy + ky },
          { x: cx, y: cy + ry, ix: cx + kx, iy: cy + ry, ox: cx - kx, oy: cy + ry },
          { x: cx - rx, y: cy, ix: cx - rx, iy: cy + ky, ox: cx - rx, oy: cy - ky },
        ],
      }],
    };
  }
  return null;
}

// ----------------------------------------------------------------- markup

export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function styleAttrs(it: VItem): string {
  const a: string[] = [];
  a.push(`fill="${it.fill ? esc(it.fill) : 'none'}"`);
  if (it.stroke && it.strokeWidth > 0) {
    a.push(`stroke="${esc(it.stroke)}"`, `stroke-width="${n(it.strokeWidth)}"`, `stroke-linecap="${it.cap ?? 'round'}"`, `stroke-linejoin="${it.join ?? 'round'}"`);
  }
  if (it.opacity < 1) a.push(`opacity="${n(it.opacity)}"`);
  return a.join(' ');
}

/**
 * Matrices keep 9 significant digits: a rotation entry rounded to 3 decimals
 * moves a point 5000 px out by more than 2 px.
 */
const mn = (v: number): string => {
  const r = Number(v.toPrecision(9));
  return Object.is(r, -0) || Math.abs(r) < 1e-12 ? '0' : String(r);
};
const tf = (m: Mat): string => (isIdentity(m) ? '' : ` transform="matrix(${m.map(mn).join(' ')})"`);

/** An arrowhead as its own little path, so it needs no <marker> and survives every viewer. */
function arrowHead(tipX: number, tipY: number, fromX: number, fromY: number, w: number, colour: string): string {
  const ang = Math.atan2(tipY - fromY, tipX - fromX);
  const len = Math.max(8, w * 4), half = Math.max(4, w * 2.2);
  const bx = tipX - Math.cos(ang) * len, by = tipY - Math.sin(ang) * len;
  const px = -Math.sin(ang) * half, py = Math.cos(ang) * half;
  return `<path d="M${n(tipX)} ${n(tipY)}L${n(bx + px)} ${n(by + py)}L${n(bx - px)} ${n(by - py)}Z" fill="${esc(colour)}" stroke="none"/>`;
}

/** Where an arrowed line's visible stroke stops, so its round cap does not poke through the head. */
function lineEnds(it: LineItem): { x1: number; y1: number; x2: number; y2: number } {
  const len = Math.hypot(it.x2 - it.x1, it.y2 - it.y1) || 1;
  const ux = (it.x2 - it.x1) / len, uy = (it.y2 - it.y1) / len;
  const cut = Math.min(len / 2, Math.max(8, it.strokeWidth * 4) * 0.7);
  return {
    x1: it.arrowStart ? it.x1 + ux * cut : it.x1, y1: it.arrowStart ? it.y1 + uy * cut : it.y1,
    x2: it.arrowEnd ? it.x2 - ux * cut : it.x2, y2: it.arrowEnd ? it.y2 - uy * cut : it.y2,
  };
}

/** Pure non-DOM axis-aligned bounding box of a vector item on the artboard. */
export function itemBox(it: VItem): Box {
  switch (it.kind) {
    case 'rect':
      return placeBox(it.m, { x: it.x, y: it.y, w: it.w, h: it.h });
    case 'ellipse':
      return placeBox(it.m, { x: it.cx - it.rx, y: it.cy - it.ry, w: it.rx * 2, h: it.ry * 2 });
    case 'line': {
      const x = Math.min(it.x1, it.x2), y = Math.min(it.y1, it.y2);
      return placeBox(it.m, { x, y, w: Math.abs(it.x2 - it.x1), h: Math.abs(it.y2 - it.y1) });
    }
    case 'text':
      return placeBox(it.m, textBox(it));
    case 'image':
      return placeBox(it.m, { x: it.x, y: it.y, w: it.w, h: it.h });
    case 'path': {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const sp of it.paths) {
        for (const nd of sp.nodes) {
          x0 = Math.min(x0, nd.x, nd.ix, nd.ox); y0 = Math.min(y0, nd.y, nd.iy, nd.oy);
          x1 = Math.max(x1, nd.x, nd.ix, nd.ox); y1 = Math.max(y1, nd.y, nd.iy, nd.oy);
        }
      }
      if (!Number.isFinite(x0)) return { x: 0, y: 0, w: 0, h: 0 };
      return placeBox(it.m, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
    case 'arrow':
    case 'raw':
      return { x: 0, y: 0, w: 0, h: 0 };
  }
}

export function resolveVectorArrowEndpoints(
  doc: VectorDoc,
  it: ArrowItem,
  boxOf: (item: VItem) => Box = itemBox,
): { a: ArrowRect; b: ArrowRect } {
  const resolve = (ep: VArrowEndpoint): ArrowRect => {
    if (ep.itemId) {
      const target = doc.items.find((i) => i.id === ep.itemId && !i.hidden);
      if (target) return boxOf(target);
    }
    return { x: ep.x, y: ep.y, w: 0, h: 0 };
  };
  return { a: resolve(it.from), b: resolve(it.to) };
}

export function resolveVectorArrowRoute(
  doc: VectorDoc,
  it: ArrowItem,
  boxOf: (item: VItem) => Box = itemBox,
): ArrowRoute {
  const { a, b } = resolveVectorArrowEndpoints(doc, it, boxOf);
  let obstacles: ArrowRect[] = [];
  if ((it.connector ?? 'straight') === 'elbow' && !it.waypoints?.length) {
    const minX = Math.min(a.x, b.x) - 200, maxX = Math.max(a.x + a.w, b.x + b.w) + 200;
    const minY = Math.min(a.y, b.y) - 200, maxY = Math.max(a.y + a.h, b.y + b.h) + 200;
    obstacles = doc.items
      .filter((o) => !o.hidden && o.kind !== 'arrow' && o.id !== it.from.itemId && o.id !== it.to.itemId)
      .map(boxOf)
      .filter((r) => r.w > 0 && r.h > 0 && r.x < maxX && r.x + r.w > minX && r.y < maxY && r.y + r.h > minY);
  }
  return computeArrowRoute(it, a, b, obstacles);
}

let labelCtx: CanvasRenderingContext2D | null = null;
function measureArrowLabel(label: string): number {
  if (typeof document === 'undefined') return label.length * 7;
  if (!labelCtx) labelCtx = document.createElement('canvas').getContext('2d');
  if (!labelCtx) return label.length * 7;
  labelCtx.font = '600 12px Inter, system-ui, sans-serif';
  return labelCtx.measureText(label).width;
}

export function arrowRouteSvgPath(route: ArrowRoute): string {
  if (route.path.kind === 'curve') {
    const b = route.path.b;
    return `M${n(b.p0.x)} ${n(b.p0.y)}C${n(b.p1.x)} ${n(b.p1.y)} ${n(b.p2.x)} ${n(b.p2.y)} ${n(b.p3.x)} ${n(b.p3.y)}`;
  }
  return route.path.pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${n(p.x)} ${n(p.y)}`).join('');
}

export function arrowMarkup(it: ArrowItem, route: ArrowRoute, labelBg = '#ffffff'): string {
  const color = esc(it.stroke ?? arrowColor({ color: undefined }));
  const width = it.strokeWidth > 0 ? it.strokeWidth : arrowWidth({});
  const dash = it.lineStyle === 'dashed' ? ' stroke-dasharray="7 5"' : it.lineStyle === 'dotted' ? ' stroke-dasharray="2 4"' : '';
  const body = `<path d="${arrowRouteSvgPath(route)}" fill="none" stroke="${color}" stroke-width="${n(width)}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`;

  const heads = arrowHeads(it);
  const len = headLen(width);
  let headSvg = '';
  for (const [kind, end] of [[heads.end, route.end], [heads.start, route.start]] as const) {
    const shape = headShape(kind, end.from, end.tip, len);
    if (!shape) continue;
    if (shape.kind === 'circle') {
      headSvg += `<circle cx="${n(shape.c.x)}" cy="${n(shape.c.y)}" r="${n(shape.r)}" fill="${color}"/>`;
    } else {
      const hd = shape.pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${n(p.x)} ${n(p.y)}`).join('') + (shape.closed ? 'Z' : '');
      headSvg += shape.fill
        ? `<path d="${hd}" fill="${color}" stroke="none"/>`
        : `<path d="${hd}" fill="none" stroke="${color}" stroke-width="${n(width)}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
  }

  let labelSvg = '';
  if (it.label) {
    const mx = route.mid.x, my = route.mid.y;
    const lw = measureArrowLabel(it.label) + 12;
    const bg = esc(labelBg || '#ffffff');
    labelSvg = `<rect x="${n(mx - lw / 2)}" y="${n(my - 10)}" width="${n(lw)}" height="20" rx="4" fill="${bg}"/><text x="${n(mx)}" y="${n(my + 0.5)}" font-family="Inter, system-ui, sans-serif" font-size="12" font-weight="600" text-anchor="middle" dominant-baseline="central" fill="${color}">${esc(it.label)}</text>`;
  }

  return `<g${it.opacity < 1 ? ` opacity="${n(it.opacity)}"` : ''}>${body}${headSvg}${labelSvg}</g>`;
}

/** The bare shape of an item (no transform, no wrapper), as SVG markup. */
export function shapeMarkup(it: VItem, ctx?: { doc: VectorDoc; boxOf?: (item: VItem) => Box }): string {
  switch (it.kind) {
    case 'path': return `<path d="${pathData(it.paths)}" ${styleAttrs(it)} fill-rule="evenodd"/>`;
    case 'rect': return `<rect x="${n(it.x)}" y="${n(it.y)}" width="${n(it.w)}" height="${n(it.h)}"${it.r > 0 ? ` rx="${n(it.r)}"` : ''} ${styleAttrs(it)}/>`;
    case 'ellipse': return `<ellipse cx="${n(it.cx)}" cy="${n(it.cy)}" rx="${n(it.rx)}" ry="${n(it.ry)}" ${styleAttrs(it)}/>`;
    case 'line': {
      const e = lineEnds(it);
      const colour = it.stroke ?? '#000000';
      const body = `<line x1="${n(e.x1)}" y1="${n(e.y1)}" x2="${n(e.x2)}" y2="${n(e.y2)}" ${styleAttrs({ ...it, fill: null })}/>`;
      if (!it.arrowStart && !it.arrowEnd) return body;
      const heads = (it.arrowEnd ? arrowHead(it.x2, it.y2, it.x1, it.y1, it.strokeWidth, colour) : '')
        + (it.arrowStart ? arrowHead(it.x1, it.y1, it.x2, it.y2, it.strokeWidth, colour) : '');
      return `<g${it.opacity < 1 ? ` opacity="${n(it.opacity)}"` : ''}>${body.replace(/ opacity="[^"]*"/, '')}${heads}</g>`;
    }
    case 'arrow': {
      const doc = ctx?.doc ?? { width: 1000, height: 1000, background: '#ffffff', items: [] };
      const route = resolveVectorArrowRoute(doc, it, ctx?.boxOf);
      return arrowMarkup(it, route, doc.background ?? '#ffffff');
    }
    case 'text': return textMarkup(it, styleAttrs(it));
    case 'image': return `<image x="${n(it.x)}" y="${n(it.y)}" width="${n(it.w)}" height="${n(it.h)}" href="${esc(it.href)}" preserveAspectRatio="none"${it.opacity < 1 ? ` opacity="${n(it.opacity)}"` : ''}/>`;
    case 'raw': return it.markup;
  }
}

/** The item placed on the artboard: its shape inside a group carrying `m`. */
export function itemMarkup(it: VItem, ctx?: { doc: VectorDoc; boxOf?: (item: VItem) => Box }): string {
  return `<g${tf(it.m)}>${shapeMarkup(it, ctx)}</g>`;
}

/** A text item's box in its own coordinates. */
export function textBox(it: TextItem): Box {
  const l = layoutText(it);
  return { x: it.x, y: it.y, w: l.width, h: l.height };
}

const META_ID = 'lossy-vector';

/**
 * The document as a standalone SVG file. The model rides along in a
 * <metadata> block, so this editor reopens its own files exactly, and any
 * other viewer still sees the picture.
 */
export function toSvg(doc: VectorDoc, options: { metadata?: boolean } = {}): string {
  const body: string[] = [];
  if (doc.background) body.push(`<rect width="${n(doc.width)}" height="${n(doc.height)}" fill="${esc(doc.background)}" data-lossy-bg="1"/>`);
  for (const it of doc.items) {
    if (it.hidden) continue;
    body.push(`<g id="${esc(it.id)}" data-name="${esc(it.name)}"${tf(it.m)}>${shapeMarkup(it, { doc })}</g>`);
  }
  const meta = options.metadata === false ? '' : `<metadata id="${META_ID}">${esc(JSON.stringify({ app: 'lossy-vector', version: 1, doc }))}</metadata>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${n(doc.width)}" height="${n(doc.height)}" viewBox="0 0 ${n(doc.width)} ${n(doc.height)}">\n${meta}\n${body.join('\n')}\n</svg>\n`;
}

export function blankDoc(width: number, height: number, background: string | null): VectorDoc {
  return { width, height, background, items: [] };
}

// ------------------------------------------------------------------- import

function num(v: string | null | undefined, d = 0): number {
  const x = parseFloat(v ?? '');
  return Number.isFinite(x) ? x : d;
}

function parseTransform(s: string | null): Mat {
  if (!s) return IDENTITY;
  let m: Mat = IDENTITY;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let hit: RegExpExecArray | null;
  while ((hit = re.exec(s))) {
    const a = hit[2]!.split(/[\s,]+/).filter(Boolean).map(Number);
    let t: Mat = IDENTITY;
    switch (hit[1]) {
      case 'matrix': if (a.length === 6) t = a as unknown as Mat; break;
      case 'translate': t = translate(a[0] ?? 0, a[1] ?? 0); break;
      case 'scale': t = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0]; break;
      case 'rotate': t = rotateAbout(((a[0] ?? 0) * Math.PI) / 180, a[1] ?? 0, a[2] ?? 0); break;
      case 'skewX': t = [1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0]; break;
      case 'skewY': t = [1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0]; break;
    }
    m = mul(m, t);
  }
  return m;
}

/** An SVG arc as cubic segments (the W3C endpoint-to-centre conversion). */
function arcToCubics(x1: number, y1: number, rx: number, ry: number, phiDeg: number, large: boolean, sweep: boolean, x2: number, y2: number): number[][] {
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]];
  const phi = (phiDeg * Math.PI) / 180, cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const xp = cos * dx + sin * dy, yp = -sin * dx + cos * dy;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const lam = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const sign = large === sweep ? -1 : 1;
  const num_ = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  const co = sign * Math.sqrt(Math.max(0, num_ / (rx * rx * yp * yp + ry * ry * xp * xp)));
  const cxp = (co * rx * yp) / ry, cyp = (-co * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number): number => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const segs = Math.ceil(Math.abs(dt) / (Math.PI / 2));
  const out: number[][] = [];
  const step = dt / segs, k = (4 / 3) * Math.tan(step / 4);
  const at = (t: number): Pt => ({ x: cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, y: cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos });
  const d = (t: number): Pt => ({ x: -rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, y: -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos });
  for (let i = 0; i < segs; i++) {
    const a = t1 + i * step, b = a + step;
    const p0 = at(a), p1 = at(b), d0 = d(a), d1 = d(b);
    out.push([p0.x + k * d0.x, p0.y + k * d0.y, p1.x - k * d1.x, p1.y - k * d1.y, p1.x, p1.y]);
  }
  return out;
}

/** Path data as editable sub-paths: every command reduced to lines and cubics. */
export function parsePathData(d: string): SubPath[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  const out: SubPath[] = [];
  let i = 0, cmd = '', x = 0, y = 0, sx = 0, sy = 0;
  let lastC: Pt | null = null, lastQ: Pt | null = null;
  let cur: SubPath | null = null;
  const isCmd = (t: string | undefined): boolean => !!t && /^[a-zA-Z]$/.test(t);
  const next = (): number => Number(tokens[i++]);
  const start = (px: number, py: number): void => {
    cur = { nodes: [corner(px, py)], closed: false };
    out.push(cur);
  };
  const cubic = (c1x: number, c1y: number, c2x: number, c2y: number, px: number, py: number): void => {
    if (!cur) start(x, y);
    const last = cur!.nodes[cur!.nodes.length - 1]!;
    last.ox = c1x; last.oy = c1y;
    cur!.nodes.push({ x: px, y: py, ix: c2x, iy: c2y, ox: px, oy: py });
    x = px; y = py;
  };
  const line = (px: number, py: number): void => cubic(x, y, px, py, px, py);
  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++]!;
    else if (!cmd) { i++; continue; }
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    const C = cmd.toUpperCase();
    let keepC = false, keepQ = false;
    switch (C) {
      case 'M': { x = next() + ox; y = next() + oy; sx = x; sy = y; start(x, y); cmd = rel ? 'l' : 'L'; break; }
      case 'L': { line(next() + ox, next() + oy); break; }
      case 'H': { line(next() + ox, y); break; }
      case 'V': { line(x, next() + oy); break; }
      case 'C': {
        const a = [next() + ox, next() + oy, next() + ox, next() + oy, next() + ox, next() + oy] as const;
        cubic(...a); lastC = { x: a[2], y: a[3] }; keepC = true; break;
      }
      case 'S': {
        const c1 = lastC ? { x: 2 * x - lastC.x, y: 2 * y - lastC.y } : { x, y };
        const a = [next() + ox, next() + oy, next() + ox, next() + oy] as const;
        cubic(c1.x, c1.y, a[0], a[1], a[2], a[3]); lastC = { x: a[0], y: a[1] }; keepC = true; break;
      }
      case 'Q': {
        const qx = next() + ox, qy = next() + oy, px = next() + ox, py = next() + oy;
        cubic(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), px + (2 / 3) * (qx - px), py + (2 / 3) * (qy - py), px, py);
        lastQ = { x: qx, y: qy }; keepQ = true; break;
      }
      case 'T': {
        const q: Pt = lastQ ? { x: 2 * x - lastQ.x, y: 2 * y - lastQ.y } : { x, y };
        const px = next() + ox, py = next() + oy;
        cubic(x + (2 / 3) * (q.x - x), y + (2 / 3) * (q.y - y), px + (2 / 3) * (q.x - px), py + (2 / 3) * (q.y - py), px, py);
        lastQ = q; keepQ = true; break;
      }
      case 'A': {
        const rx = next(), ry = next(), rot = next(), large = next() !== 0, sweep = next() !== 0;
        const px = next() + ox, py = next() + oy;
        for (const c of arcToCubics(x, y, rx, ry, rot, large, sweep, px, py)) cubic(c[0]!, c[1]!, c[2]!, c[3]!, c[4]!, c[5]!);
        break;
      }
      case 'Z': {
        if (cur) {
          const sp = cur as SubPath;
          const first = sp.nodes[0]!, last = sp.nodes[sp.nodes.length - 1]!;
          // A closing segment that ends on the start merges into the first node.
          if (sp.nodes.length > 1 && Math.abs(last.x - first.x) < 1e-6 && Math.abs(last.y - first.y) < 1e-6) {
            first.ix = last.ix; first.iy = last.iy;
            sp.nodes.pop();
          }
          sp.closed = true;
        }
        x = sx; y = sy; cur = null; cmd = '';
        break;
      }
      default: i++;
    }
    if (!keepC) lastC = null;
    if (!keepQ) lastQ = null;
    if (Number.isNaN(x) || Number.isNaN(y)) break;
  }
  return out.filter((s) => s.nodes.length > 0);
}

/** Presentation attributes plus a `style` attribute, the child winning over what it inherits. */
function styleOf(el: Element, inherited: Record<string, string>): Record<string, string> {
  const s: Record<string, string> = { ...inherited };
  for (const k of ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'fill-opacity', 'stroke-opacity', 'font-size', 'font-family', 'font-weight', 'font-style', 'display', 'visibility']) {
    const v = el.getAttribute(k);
    if (v !== null) s[k] = v;
  }
  for (const decl of (el.getAttribute('style') ?? '').split(';')) {
    const [k, v] = decl.split(':').map((x) => x.trim());
    if (k && v) s[k] = v;
  }
  return s;
}

function paint(v: string | undefined, fallback: string | null): string | null {
  if (v === undefined) return fallback;
  if (v === 'none' || v === 'transparent') return null;
  if (v.startsWith('url(')) return fallback ?? '#000000';
  return v;
}

/**
 * An SVG file as a document. Files this editor wrote come back from their
 * <metadata> exactly; anything else is taken apart element by element, and
 * what has no editable equivalent here is kept as raw markup.
 */
export function fromSvg(text: string, name = 'Imported'): VectorDoc {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.nodeName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) throw new Error(`${name} is not a readable SVG file.`);
  const meta = svg.querySelector(`metadata#${META_ID}`);
  if (meta?.textContent) {
    try {
      const data = JSON.parse(meta.textContent) as { app?: string; doc?: VectorDoc };
      if (data.app === 'lossy-vector' && data.doc && Array.isArray(data.doc.items)) return data.doc;
    } catch { /* fall through to the element import */ }
  }

  const vb = (svg.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
  const hasVb = vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0;
  const width = Math.round(num(svg.getAttribute('width'), hasVb ? vb[2]! : 1000)) || 1000;
  const height = Math.round(num(svg.getAttribute('height'), hasVb ? vb[3]! : 1000)) || 1000;
  // The viewBox maps into the width × height the file asks for.
  const root: Mat = hasVb ? mul(scaleAbout(width / vb[2]!, height / vb[3]!, 0, 0), translate(-vb[0]!, -vb[1]!)) : IDENTITY;

  const items: VItem[] = [];
  const serializer = new XMLSerializer();
  const defs = Array.from(svg.querySelectorAll('defs, style')).map((d) => serializer.serializeToString(d)).join('');
  const counts: Record<string, number> = {};
  const label = (kind: string, el: Element): string => {
    const given = el.getAttribute('data-name') ?? el.getAttribute('inkscape:label') ?? el.getAttribute('id');
    if (given) return given;
    counts[kind] = (counts[kind] ?? 0) + 1;
    return `${kind[0]!.toUpperCase()}${kind.slice(1)} ${counts[kind]}`;
  };

  const walk = (el: Element, m: Mat, inherited: Record<string, string>): void => {
    const tag = el.localName;
    if (['defs', 'metadata', 'style', 'title', 'desc', 'clipPath', 'mask', 'symbol', 'marker', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'script'].includes(tag)) return;
    if (el.getAttribute('data-lossy-bg')) return;
    const here = mul(m, parseTransform(el.getAttribute('transform')));
    const st = styleOf(el, inherited);
    if (st['display'] === 'none') return;
    const fill = paint(st['fill'], '#000000');
    const stroke = paint(st['stroke'], null);
    const base = {
      id: newId(), name: '', m: here, fill, stroke,
      strokeWidth: stroke ? num(st['stroke-width'], 1) : 1,
      opacity: num(st['opacity'], 1),
      cap: (['butt', 'round', 'square'].includes(st['stroke-linecap'] ?? '') ? st['stroke-linecap'] : 'butt') as 'butt' | 'round' | 'square',
      join: (['miter', 'round', 'bevel'].includes(st['stroke-linejoin'] ?? '') ? st['stroke-linejoin'] : 'miter') as 'miter' | 'round' | 'bevel',
      hidden: st['visibility'] === 'hidden' || undefined,
    };
    const attr = (k: string): number => num(el.getAttribute(k));
    switch (tag) {
      case 'svg':
      case 'g':
      case 'a':
        for (const child of Array.from(el.children)) walk(child, here, st);
        return;
      case 'path': {
        const paths = parsePathData(el.getAttribute('d') ?? '');
        if (paths.length) items.push({ ...base, name: label('path', el), kind: 'path', paths });
        return;
      }
      case 'rect':
        items.push({ ...base, name: label('rectangle', el), kind: 'rect', x: attr('x'), y: attr('y'), w: attr('width'), h: attr('height'), r: num(el.getAttribute('rx') ?? el.getAttribute('ry')) });
        return;
      case 'circle':
        items.push({ ...base, name: label('ellipse', el), kind: 'ellipse', cx: attr('cx'), cy: attr('cy'), rx: attr('r'), ry: attr('r') });
        return;
      case 'ellipse':
        items.push({ ...base, name: label('ellipse', el), kind: 'ellipse', cx: attr('cx'), cy: attr('cy'), rx: attr('rx'), ry: attr('ry') });
        return;
      case 'line':
        items.push({ ...base, fill: null, stroke: stroke ?? '#000000', name: label('line', el), kind: 'line', x1: attr('x1'), y1: attr('y1'), x2: attr('x2'), y2: attr('y2'), arrowStart: false, arrowEnd: false });
        return;
      case 'polyline':
      case 'polygon': {
        const v = (el.getAttribute('points') ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
        const nodes: PathNode[] = [];
        for (let k = 0; k + 1 < v.length; k += 2) nodes.push(corner(v[k]!, v[k + 1]!));
        if (nodes.length) items.push({ ...base, name: label('path', el), kind: 'path', paths: [{ nodes, closed: tag === 'polygon' }] });
        return;
      }
      case 'image': {
        const href = el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? '';
        items.push({ ...base, name: label('image', el), kind: 'image', x: attr('x'), y: attr('y'), w: attr('width'), h: attr('height'), href });
        return;
      }
      case 'text': {
        // A tspan placed on its own y starts a line; the others continue it.
        const lines: string[] = [];
        for (const t of Array.from(el.querySelectorAll('tspan'))) {
          if (!lines.length || t.hasAttribute('y')) lines.push(t.textContent ?? '');
          else lines[lines.length - 1] += t.textContent ?? '';
        }
        const text = lines.length ? lines.join('\n') : (el.textContent ?? '');
        const size = num(st['font-size'], 16);
        const firstSpan = el.querySelector('tspan');
        const x = num(el.getAttribute('x') ?? firstSpan?.getAttribute('x'));
        const y = num(el.getAttribute('y') ?? firstSpan?.getAttribute('y')) - size * 0.95;
        const font = (st['font-family'] ?? 'DejaVu Sans').split(',')[0]!.replace(/['"]/g, '').trim() || 'DejaVu Sans';
        items.push({ ...base, name: label('text', el), kind: 'text', x, y, text, size, font, bold: /bold|[6-9]00/.test(st['font-weight'] ?? ''), italic: (st['font-style'] ?? '') === 'italic' });
        return;
      }
      default: {
        // <use>, <foreignObject> and the rest: kept as they were, with the
        // file's defs so references inside them still resolve.
        const markup = serializer.serializeToString(el).replace(/\s+transform="[^"]*"/, '');
        items.push({ ...base, name: label(tag, el), kind: 'raw', markup: defs + markup });
      }
    }
  };
  for (const child of Array.from(svg.children)) walk(child, root, {});
  return { width, height, background: null, items };
}
