import { ctx2d, newReadableCanvas } from './canvas';
import { textLayerPad } from './text';
import { rasterRef } from './tiles/layer';
import { boundsOf, placementOf } from './transform';
import type { ArrowAnchor, ArrowEndpoint, ArrowHead, ArrowLineStyle, ConnectorStyle, DocArrow, DocState, Layer } from './types';

/**
 * R-node-style vector connector arrows: attach to any layer (text, shape,
 * paint, image) or free canvas coordinates, with Straight / Curved / Elbow
 * routing (including obstacle avoidance), Solid / Dashed / Dotted strokes,
 * 5 arrowhead styles, endpoint/bend editing, and inline labels.
 */

export interface ArrowPt {
  x: number;
  y: number;
}

export interface ArrowRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Bezier3 {
  p0: ArrowPt;
  p1: ArrowPt;
  p2: ArrowPt;
  p3: ArrowPt;
}

export interface ArrowRoute {
  path: { kind: 'curve'; b: Bezier3 } | { kind: 'poly'; pts: ArrowPt[] };
  start: { from: ArrowPt; tip: ArrowPt };
  end: { from: ArrowPt; tip: ArrowPt };
  mid: ArrowPt;
}

export type HeadShape =
  | { kind: 'poly'; pts: ArrowPt[]; closed: boolean; fill: boolean }
  | { kind: 'circle'; c: ArrowPt; r: number };

export type BendHandle =
  | { kind: 'point'; index: number; at: ArrowPt }
  | { kind: 'insert'; index: number; at: ArrowPt }
  | { kind: 'segment'; index: number; at: ArrowPt; horizontal: boolean };

export const ARROW_LEN = 11;
export const ARROW_HALF_ANGLE = 0.42;
export const DEFAULT_ARROW_WIDTH = 2;
export const DEFAULT_ARROW_COLOR = '#4f7df3';
export const ELBOW_STUB = 22;
export const CONNECT_HANDLE_R = 8;
export const CONNECT_HANDLE_GAP = 16;
export const ARROW_END_R = 5.5;

export const NEW_ARROW_DEFAULTS: Pick<DocArrow, 'connector' | 'lineStyle' | 'startArrow' | 'endArrow' | 'color' | 'width'> = {
  connector: 'straight',
  lineStyle: 'solid',
  startArrow: 'none',
  endArrow: 'triangle',
  color: DEFAULT_ARROW_COLOR,
  width: DEFAULT_ARROW_WIDTH,
};

export const CONNECTOR_STYLES: readonly ConnectorStyle[] = ['straight', 'curved', 'elbow'];
export const ARROW_LINE_STYLES: readonly ArrowLineStyle[] = ['solid', 'dashed', 'dotted'];
export const ARROW_HEADS: readonly ArrowHead[] = ['none', 'triangle', 'open', 'diamond', 'circle'];

const MAX_ARROWS_PER_PAGE = 500;
const MAX_WAYPOINTS = 64;
const CLEAR = 12;

const NORMALS: readonly ArrowPt[] = [
  { x: -1, y: 0 },
  { x: 1, y: 0 },
  { x: 0, y: -1 },
  { x: 0, y: 1 },
];

const SIDES: readonly ArrowAnchor[] = [
  { x: 0.5, y: 0 },
  { x: 1, y: 0.5 },
  { x: 0.5, y: 1 },
  { x: 0, y: 0.5 },
];

export function arrowWidth(a: Pick<DocArrow, 'width'>): number {
  const w = a.width ?? DEFAULT_ARROW_WIDTH;
  return Number.isFinite(w) ? Math.max(0.5, Math.min(16, w)) : DEFAULT_ARROW_WIDTH;
}

export function arrowColor(a: Pick<DocArrow, 'color'>): string {
  return typeof a.color === 'string' && a.color.trim() ? a.color.trim() : DEFAULT_ARROW_COLOR;
}

export function arrowHeads(a: Pick<DocArrow, 'startArrow' | 'endArrow'>): { start: ArrowHead; end: ArrowHead } {
  return {
    start: a.startArrow ?? 'none',
    end: a.endArrow ?? 'triangle',
  };
}

export function headLen(width: number): number {
  return ARROW_LEN + Math.max(0, width - DEFAULT_ARROW_WIDTH) * 2;
}

/** Visible document-space box of a layer for attaching & trimming arrows cleanly. */
export function layerArrowBox(layer: Layer): ArrowRect {
  const ref = rasterRef(layer);
  const place = placementOf(layer);
  const b = boundsOf(place, 0, 0, ref.width, ref.height);
  if (layer.text?.shape && Math.abs(layer.rotation) < 1e-3) {
    const pad = textLayerPad(layer.text);
    const sx = Math.abs(place.scaleX);
    const sy = Math.abs(place.scaleY);
    const px = pad * sx;
    const py = pad * sy;
    if (b.w > px * 2 + 4 && b.h > py * 2 + 4) {
      return { x: b.x + px, y: b.y + py, w: b.w - px * 2, h: b.h - py * 2 };
    }
  }
  return { x: b.x, y: b.y, w: b.w, h: b.h };
}

export function resolveEndpointRect(doc: DocState, ep: ArrowEndpoint): ArrowRect {
  if (ep.layerId !== undefined) {
    const layer = doc.layers.find((l) => l.id === ep.layerId && l.visible);
    if (layer) return layerArrowBox(layer);
  }
  return { x: ep.x, y: ep.y, w: 0, h: 0 };
}

export function boxesMid(a: ArrowRect, b: ArrowRect): ArrowPt {
  return { x: (a.x + a.w / 2 + b.x + b.w / 2) / 2, y: (a.y + a.h / 2 + b.y + b.h / 2) / 2 };
}

export function anchorPoint(r: ArrowRect, a: ArrowAnchor): ArrowPt {
  return { x: r.x + a.x * r.w, y: r.y + a.y * r.h };
}

export function anchorNormal(a: ArrowAnchor): ArrowPt {
  const d = [a.x, 1 - a.x, a.y, 1 - a.y];
  let best = 0;
  for (let i = 1; i < 4; i++) if (d[i]! < d[best]!) best = i;
  return NORMALS[best]!;
}

export function facingAnchor(r: ArrowRect, toward: ArrowPt): ArrowAnchor {
  const dx = (toward.x - (r.x + r.w / 2)) / (r.w || 1);
  const dy = (toward.y - (r.y + r.h / 2)) / (r.h || 1);
  if (Math.abs(dx) >= Math.abs(dy)) return { x: dx >= 0 ? 1 : 0, y: 0.5 };
  return { x: 0.5, y: dy >= 0 ? 1 : 0 };
}

export function anchorAt(r: ArrowRect, p: ArrowPt, snap: number): ArrowAnchor | undefined {
  if (r.w <= 0 || r.h <= 0) return undefined;
  const u = (p.x - r.x) / r.w;
  const v = (p.y - r.y) / r.h;
  if (u > 0.25 && u < 0.75 && v > 0.25 && v < 0.75) return undefined;
  const d = [Math.abs(p.x - r.x), Math.abs(r.x + r.w - p.x), Math.abs(p.y - r.y), Math.abs(r.y + r.h - p.y)];
  let side = 0;
  for (let i = 1; i < 4; i++) if (d[i]! < d[side]!) side = i;
  const horizontal = side >= 2;
  const len = horizontal ? r.w : r.h;
  let t = Math.max(0, Math.min(1, horizontal ? u : v));
  const q = Math.round(t * 4) / 4;
  if (Math.abs(q - t) * len <= snap) t = q;
  const fixed = side === 0 || side === 2 ? 0 : 1;
  return horizontal ? { x: t, y: fixed } : { x: fixed, y: t };
}

export function borderAnchor(r: ArrowRect, p: ArrowPt): ArrowAnchor {
  const u = r.w > 0 ? (p.x - r.x) / r.w : 0.5;
  const v = r.h > 0 ? (p.y - r.y) / r.h : 0.5;
  return {
    x: Math.max(0, Math.min(1, Math.round(u * 1000) / 1000)),
    y: Math.max(0, Math.min(1, Math.round(v * 1000) / 1000)),
  };
}

/** Four blue connection handles centered outside the 4 sides of a selected box. */
export function connectHandles(
  r: ArrowRect,
  scale: number,
): { anchor: ArrowAnchor; x: number; y: number; r: number; dir: ArrowPt }[] {
  const k = 1 / Math.max(0.05, scale);
  const g = CONNECT_HANDLE_GAP * k;
  const rad = CONNECT_HANDLE_R * k;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return [
    { anchor: { x: 0.5, y: 0 }, x: cx, y: r.y - g, r: rad, dir: { x: 0, y: -1 } },
    { anchor: { x: 1, y: 0.5 }, x: r.x + r.w + g, y: cy, r: rad, dir: { x: 1, y: 0 } },
    { anchor: { x: 0.5, y: 1 }, x: cx, y: r.y + r.h + g, r: rad, dir: { x: 0, y: 1 } },
    { anchor: { x: 0, y: 0.5 }, x: r.x - g, y: cy, r: rad, dir: { x: -1, y: 0 } },
  ];
}

function segmentExitRect(from: ArrowRect, to: ArrowRect): ArrowPt {
  const cx = from.x + from.w / 2;
  const cy = from.y + from.h / 2;
  if (from.w <= 0 || from.h <= 0) return { x: cx, y: cy };
  const dx = to.x + to.w / 2 - cx;
  const dy = to.y + to.h / 2 - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const tx = dx === 0 ? Infinity : (from.w / 2) / Math.abs(dx);
  const ty = dy === 0 ? Infinity : (from.h / 2) / Math.abs(dy);
  const t = Math.min(tx, ty);
  return { x: cx + dx * t, y: cy + dy * t };
}

export function bezierPoint(b: Bezier3, t: number): ArrowPt {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const bb = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * b.p0.x + bb * b.p1.x + c * b.p2.x + d * b.p3.x,
    y: a * b.p0.y + bb * b.p1.y + c * b.p2.y + d * b.p3.y,
  };
}

function bezierSlice(b: Bezier3, t0: number, t1: number): Bezier3 {
  const lerp = (a: ArrowPt, c: ArrowPt, t: number): ArrowPt => ({
    x: a.x + (c.x - a.x) * t,
    y: a.y + (c.y - a.y) * t,
  });
  const split = (c: Bezier3, t: number): [Bezier3, Bezier3] => {
    const q0 = lerp(c.p0, c.p1, t), q1 = lerp(c.p1, c.p2, t), q2 = lerp(c.p2, c.p3, t);
    const r0 = lerp(q0, q1, t), r1 = lerp(q1, q2, t);
    const s = lerp(r0, r1, t);
    return [{ p0: c.p0, p1: q0, p2: r0, p3: s }, { p0: s, p1: r1, p2: q2, p3: c.p3 }];
  };
  const [, right] = split(b, t0);
  const localT = t0 < 1 ? (t1 - t0) / (1 - t0) : 0;
  const [sub] = split(right, localT);
  return sub;
}

function rectCrossing(b: Bezier3, rx: number, ry: number, rw: number, rh: number, fromStart: boolean): number {
  if (rw <= 0 || rh <= 0) return fromStart ? 0 : 1;
  const inside = (p: ArrowPt): boolean => p.x >= rx && p.x <= rx + rw && p.y >= ry && p.y <= ry + rh;
  const N = 48;
  let lo = fromStart ? 0 : 1;
  let hi = fromStart ? 1 : 0;
  if (fromStart) {
    let found = false;
    for (let i = 1; i <= N; i++) {
      const t = i / N;
      if (!inside(bezierPoint(b, t))) { hi = t; lo = (i - 1) / N; found = true; break; }
    }
    if (!found) return 0;
  } else {
    let found = false;
    for (let i = N - 1; i >= 0; i--) {
      const t = i / N;
      if (!inside(bezierPoint(b, t))) { lo = t; hi = (i + 1) / N; found = true; break; }
    }
    if (!found) return 1;
  }
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2;
    const pIn = inside(bezierPoint(b, mid));
    if (fromStart) { if (pIn) lo = mid; else hi = mid; }
    else { if (pIn) hi = mid; else lo = mid; }
  }
  return fromStart ? hi : lo;
}

function simplify(pts: ArrowPt[]): ArrowPt[] {
  const out: ArrowPt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-6 && Math.abs(last.y - p.y) < 1e-6) continue;
    out.push(p);
    while (out.length >= 3) {
      const [a, b, c] = out.slice(-3) as [ArrowPt, ArrowPt, ArrowPt];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cross) > 1e-6) break;
      out.splice(out.length - 2, 1);
    }
  }
  return out;
}

export function elbowPoints(p0: ArrowPt, n0: ArrowPt, p3: ArrowPt, n3: ArrowPt, stub = ELBOW_STUB): ArrowPt[] {
  const s = { x: p0.x + n0.x * stub, y: p0.y + n0.y * stub };
  const e = { x: p3.x + n3.x * stub, y: p3.y + n3.y * stub };
  const h0 = n0.x !== 0;
  const h3 = n3.x !== 0;
  let mid: ArrowPt[];
  if (h0 && h3) {
    const mx = (s.x + e.x) / 2;
    mid = [{ x: mx, y: s.y }, { x: mx, y: e.y }];
  } else if (!h0 && !h3) {
    const my = (s.y + e.y) / 2;
    mid = [{ x: s.x, y: my }, { x: e.x, y: my }];
  } else if (h0) {
    mid = [{ x: e.x, y: s.y }];
  } else {
    mid = [{ x: s.x, y: e.y }];
  }
  return simplify([p0, s, ...mid, e, p3]);
}

function elbowThrough(p0: ArrowPt, n0: ArrowPt, via: ArrowPt[], p3: ArrowPt, n3: ArrowPt, stub = ELBOW_STUB): ArrowPt[] {
  const s = { x: p0.x + n0.x * stub, y: p0.y + n0.y * stub };
  const e = { x: p3.x + n3.x * stub, y: p3.y + n3.y * stub };
  const out: ArrowPt[] = [p0, s];
  let horizontal = n0.x !== 0;
  for (const q of [...via, e]) {
    const cur = out[out.length - 1]!;
    const inRow = Math.abs(cur.y - q.y) < 1e-6, inCol = Math.abs(cur.x - q.x) < 1e-6;
    if (inRow && inCol) continue;
    if (inRow) horizontal = true;
    else if (inCol) horizontal = false;
    else {
      out.push(horizontal ? { x: q.x, y: cur.y } : { x: cur.x, y: q.y });
      horizontal = !horizontal;
    }
    out.push(q);
  }
  out.push(p3);
  return simplify(out);
}

function smoothThrough(pts: ArrowPt[], steps = 14): ArrowPt[] {
  const out: ArrowPt[] = [pts[0]!];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!, p1 = pts[i]!, p2 = pts[i + 1]!, p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps, t2 = t * t, t3 = t2 * t;
      const f = (a: number, b: number, c: number, d: number): number =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push({ x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) });
    }
  }
  return out;
}

function polyMid(pts: ArrowPt[]): ArrowPt {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
  let left = total / 2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (seg >= left && seg > 0) {
      const t = left / seg;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    left -= seg;
  }
  return pts[0]!;
}

function makePoly(pts: ArrowPt[], mid?: ArrowPt): ArrowRoute {
  const n = pts.length;
  return {
    path: { kind: 'poly', pts },
    start: { from: pts[1] ?? pts[0]!, tip: pts[0]! },
    end: { from: pts[n - 2] ?? pts[n - 1]!, tip: pts[n - 1]! },
    mid: mid ?? polyMid(pts),
  };
}

function cutsRect(p: ArrowPt, q: ArrowPt, r: ArrowRect): boolean {
  const pad = 2;
  const x0 = r.x + pad, x1 = r.x + r.w - pad, y0 = r.y + pad, y1 = r.y + r.h - pad;
  if (x1 <= x0 || y1 <= y0) return false;
  if (Math.abs(p.y - q.y) < 1e-6) {
    const lo = Math.min(p.x, q.x), hi = Math.max(p.x, q.x);
    return p.y > y0 && p.y < y1 && hi > x0 && lo < x1;
  }
  if (Math.abs(p.x - q.x) < 1e-6) {
    const lo = Math.min(p.y, q.y), hi = Math.max(p.y, q.y);
    return p.x > x0 && p.x < x1 && hi > y0 && lo < y1;
  }
  for (let t = 0.1; t < 1; t += 0.2) {
    const x = p.x + (q.x - p.x) * t, y = p.y + (q.y - p.y) * t;
    if (x > x0 && x < x1 && y > y0 && y < y1) return true;
  }
  return false;
}

function routeCost(pts: ArrowPt[], obstacles: ArrowRect[]): number {
  let hits = 0, len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += Math.abs(pts[i]!.x - pts[i - 1]!.x) + Math.abs(pts[i]!.y - pts[i - 1]!.y);
    for (const r of obstacles) if (cutsRect(pts[i - 1]!, pts[i]!, r)) hits++;
  }
  return hits * 100000 + len + (pts.length - 2) * 30;
}

function pageObstacles(doc: DocState, arrow: DocArrow, a: ArrowRect, b: ArrowRect): ArrowRect[] {
  const minX = Math.min(a.x, b.x) - 200, maxX = Math.max(a.x + a.w, b.x + b.w) + 200;
  const minY = Math.min(a.y, b.y) - 200, maxY = Math.max(a.y + a.h, b.y + b.h) + 200;
  const out: ArrowRect[] = [];
  for (const l of doc.layers) {
    if (!l.visible || l.kind === 'group' || l.kind === 'adjustment') continue;
    if (l.lockPosition && l.lockPixels && l.lockAll) continue; // skip background sheet
    if (/^background$/i.test(l.name) && l.x === 0 && l.y === 0) continue;
    if (l.id === arrow.from.layerId || l.id === arrow.to.layerId) continue;
    const r = layerArrowBox(l);
    if (r.x < maxX && r.x + r.w > minX && r.y < maxY && r.y + r.h > minY) out.push(r);
  }
  return out;
}

function routeAround(fromAnchor: ArrowAnchor | undefined, toAnchor: ArrowAnchor | undefined, a: ArrowRect, b: ArrowRect, near: ArrowRect[]): ArrowPt[] {
  const froms = fromAnchor ? [fromAnchor] : SIDES;
  const tos = toAnchor ? [toAnchor] : SIDES;
  let best: ArrowPt[] | null = null, bestCost = Infinity;
  for (const fa of froms) {
    for (const ta of tos) {
      const p0 = anchorPoint(a, fa), p3 = anchorPoint(b, ta);
      const n0 = anchorNormal(fa), n3 = anchorNormal(ta);
      const base = elbowPoints(p0, n0, p3, n3);
      const candidates: ArrowPt[][] = [base];
      const s = { x: p0.x + n0.x * ELBOW_STUB, y: p0.y + n0.y * ELBOW_STUB };
      const e = { x: p3.x + n3.x * ELBOW_STUB, y: p3.y + n3.y * ELBOW_STUB };
      const h0 = n0.x !== 0, h3 = n3.x !== 0;
      const xs = [...near, a, b].flatMap((r) => [r.x - CLEAR, r.x + r.w + CLEAR]);
      const ys = [...near, a, b].flatMap((r) => [r.y - CLEAR, r.y + r.h + CLEAR]);
      if (h0 && h3) {
        for (const mx of xs) candidates.push(simplify([p0, s, { x: mx, y: s.y }, { x: mx, y: e.y }, e, p3]));
        for (const my of ys) candidates.push(simplify([p0, s, { x: s.x, y: my }, { x: e.x, y: my }, e, p3]));
      } else if (!h0 && !h3) {
        for (const my of ys) candidates.push(simplify([p0, s, { x: s.x, y: my }, { x: e.x, y: my }, e, p3]));
        for (const mx of xs) candidates.push(simplify([p0, s, { x: mx, y: s.y }, { x: mx, y: e.y }, e, p3]));
      }
      for (const c of candidates) {
        const own = [a, b].some((r) => c.slice(1, -1).some((pt, i, arr) => i > 0 && cutsRect(arr[i - 1]!, pt, r)));
        const k = routeCost(c, near) + (own ? 50000 : 0);
        if (k < bestCost) { bestCost = k; best = c; }
      }
    }
  }
  return best ?? elbowPoints(anchorPoint(a, SIDES[1]!), anchorNormal(SIDES[1]!), anchorPoint(b, SIDES[3]!), anchorNormal(SIDES[3]!));
}

export type ArrowRouteSpec = {
  from: { anchor?: ArrowAnchor };
  to: { anchor?: ArrowAnchor };
  connector?: ConnectorStyle;
  waypoints?: ArrowAnchor[];
  labelOffset?: ArrowAnchor;
};

export function worldWaypoints(arrow: Pick<DocArrow, 'waypoints'>, a: ArrowRect, b: ArrowRect): ArrowPt[] {
  if (!arrow.waypoints?.length) return [];
  const o = boxesMid(a, b);
  return arrow.waypoints.map((p) => ({ x: o.x + p.x, y: o.y + p.y }));
}

export function computeArrowRoute(
  arrow: ArrowRouteSpec,
  a: ArrowRect,
  b: ArrowRect,
  obstacles: ArrowRect[],
): ArrowRoute {
  const connector: ConnectorStyle = arrow.connector ?? 'straight';
  const wps = worldWaypoints(arrow, a, b);
  const applyOffset = (r: ArrowRoute): ArrowRoute =>
    arrow.labelOffset
      ? { ...r, mid: { x: r.mid.x + arrow.labelOffset.x, y: r.mid.y + arrow.labelOffset.y } }
      : r;

  if (wps.length) {
    const first = wps[0]!, last = wps[wps.length - 1]!;
    if (connector === 'elbow') {
      const fa = arrow.from.anchor ?? facingAnchor(a, first);
      const ta = arrow.to.anchor ?? facingAnchor(b, last);
      return applyOffset(makePoly(elbowThrough(anchorPoint(a, fa), anchorNormal(fa), wps, anchorPoint(b, ta), anchorNormal(ta))));
    }
    const start = arrow.from.anchor ? anchorPoint(a, arrow.from.anchor) : segmentExitRect(a, { x: first.x, y: first.y, w: 0, h: 0 });
    const end = arrow.to.anchor ? anchorPoint(b, arrow.to.anchor) : segmentExitRect(b, { x: last.x, y: last.y, w: 0, h: 0 });
    const ctrl = [start, ...wps, end];
    return applyOffset(makePoly(connector === 'straight' ? ctrl : smoothThrough(ctrl)));
  }

  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const centreMid = { x: (ac.x + bc.x) / 2, y: (ac.y + bc.y) / 2 };
  const faExplicit = arrow.from.anchor;
  const taExplicit = arrow.to.anchor;
  const anchored = Boolean(faExplicit || taExplicit);

  if (connector === 'elbow') {
    return applyOffset(makePoly(routeAround(faExplicit, taExplicit, a, b, obstacles)));
  }

  if (connector === 'straight') {
    if (!anchored) {
      return applyOffset(makePoly([segmentExitRect(a, b), segmentExitRect(b, a)], centreMid));
    }
    const p0 = faExplicit ? anchorPoint(a, faExplicit) : null;
    const p3 = taExplicit ? anchorPoint(b, taExplicit) : null;
    const start = p0 ?? segmentExitRect(a, { x: p3!.x, y: p3!.y, w: 0, h: 0 });
    const end = p3 ?? segmentExitRect(b, { x: p0!.x, y: p0!.y, w: 0, h: 0 });
    return applyOffset(makePoly([start, end]));
  }

  if (!anchored) {
    const curve: Bezier3 = {
      p0: ac,
      p1: { x: ac.x + (bc.x - ac.x) * 0.35, y: ac.y },
      p2: { x: bc.x - (bc.x - ac.x) * 0.35, y: bc.y },
      p3: bc,
    };
    const t0 = rectCrossing(curve, a.x, a.y, a.w, a.h, true);
    const t1 = rectCrossing(curve, b.x, b.y, b.w, b.h, false);
    const drawn = t1 - t0 > 1e-6 ? bezierSlice(curve, t0, t1) : curve;
    return applyOffset({
      path: { kind: 'curve', b: drawn },
      start: { from: drawn.p1, tip: drawn.p0 },
      end: { from: drawn.p2, tip: drawn.p3 },
      mid: centreMid,
    });
  }

  const fa = faExplicit ?? facingAnchor(a, anchorPoint(b, taExplicit!));
  const ta = taExplicit ?? facingAnchor(b, anchorPoint(a, faExplicit!));
  const p0 = anchorPoint(a, fa);
  const p3 = anchorPoint(b, ta);
  const n0 = a.w > 0 && a.h > 0 ? anchorNormal(fa) : { x: Math.sign(p3.x - p0.x) || 1, y: 0 };
  const n3 = b.w > 0 && b.h > 0 ? anchorNormal(ta) : { x: Math.sign(p0.x - p3.x) || -1, y: 0 };
  const k = Math.max(24, Math.min(160, Math.hypot(p3.x - p0.x, p3.y - p0.y) * 0.4));
  const curve: Bezier3 = {
    p0,
    p1: { x: p0.x + n0.x * k, y: p0.y + n0.y * k },
    p2: { x: p3.x + n3.x * k, y: p3.y + n3.y * k },
    p3,
  };
  return applyOffset({
    path: { kind: 'curve', b: curve },
    start: { from: curve.p1, tip: p0 },
    end: { from: curve.p2, tip: p3 },
    mid: bezierPoint(curve, 0.5),
  });
}

export function arrowRoute(doc: DocState, arrow: DocArrow): ArrowRoute {
  const a = resolveEndpointRect(doc, arrow.from);
  const b = resolveEndpointRect(doc, arrow.to);
  const obstacles = (arrow.connector ?? 'straight') === 'elbow' && !arrow.waypoints?.length
    ? pageObstacles(doc, arrow, a, b)
    : [];
  return computeArrowRoute(arrow, a, b, obstacles);
}

function nearestOn(pts: ArrowPt[], p: ArrowPt): ArrowPt {
  let best = pts[0]!, bestD = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
    const q = { x: a.x + dx * t, y: a.y + dy * t };
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < bestD) { bestD = d; best = q; }
  }
  return best;
}

export function bendHandles(arrow: Pick<DocArrow, 'connector' | 'label'>, route: ArrowRoute, wps: ArrowPt[]): BendHandle[] {
  const t = arrow.label && !wps.length ? 0.3 : 0.5;
  if (route.path.kind !== 'poly') {
    return [{ kind: 'insert', index: 0, at: bezierPoint(route.path.b, t) }];
  }
  const pts = route.path.pts;
  if ((arrow.connector ?? 'straight') === 'elbow') {
    const out: BendHandle[] = [];
    for (let i = 1; i < pts.length - 2; i++) {
      const p = pts[i]!, q = pts[i + 1]!;
      const horizontal = Math.abs(p.y - q.y) < 1e-6;
      if (!horizontal && Math.abs(p.x - q.x) > 1e-6) continue;
      out.push({ kind: 'segment', index: i, at: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, horizontal });
    }
    if (!out.length) pts.slice(1, -1).forEach((at, index) => out.push({ kind: 'point', index, at }));
    return out;
  }
  const ctrl = [route.start.tip, ...wps, route.end.tip];
  const out: BendHandle[] = wps.map((at, index) => ({ kind: 'point' as const, index, at }));
  for (let i = 0; i < ctrl.length - 1; i++) {
    const at = { x: ctrl[i]!.x + (ctrl[i + 1]!.x - ctrl[i]!.x) * t, y: ctrl[i]!.y + (ctrl[i + 1]!.y - ctrl[i]!.y) * t };
    out.push({ kind: 'insert', index: i, at: (arrow.connector ?? 'straight') === 'straight' ? at : nearestOn(pts, at) });
  }
  return out;
}

export function dragElbowSegment(
  route: ArrowRoute,
  index: number,
  to: ArrowPt,
  a: ArrowRect,
  b: ArrowRect,
): { waypoints: ArrowPt[]; fromAnchor?: ArrowAnchor; toAnchor?: ArrowAnchor } | null {
  if (route.path.kind !== 'poly') return null;
  const pts = route.path.pts.map((p) => ({ ...p }));
  const n = pts.length;
  if (index < 1 || index > n - 3) return null;
  const p = pts[index]!, q = pts[index + 1]!;
  if (Math.abs(p.y - q.y) < 1e-6) p.y = q.y = to.y;
  else p.x = q.x = to.x;
  return {
    waypoints: pts.slice(1, -1),
    fromAnchor: a.w > 0 ? borderAnchor(a, pts[0]!) : undefined,
    toAnchor: b.w > 0 ? borderAnchor(b, pts[n - 1]!) : undefined,
  };
}

export function routeSamples(route: ArrowRoute, steps = 32): ArrowPt[] {
  if (route.path.kind === 'poly') return route.path.pts;
  const out: ArrowPt[] = [];
  for (let i = 0; i <= steps; i++) out.push(bezierPoint(route.path.b, i / steps));
  return out;
}

export function routeDistance(route: ArrowRoute, p: ArrowPt): number {
  const pts = routeSamples(route);
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
    best = Math.min(best, Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t)));
  }
  return best;
}

export function hitTestArrow(doc: DocState, p: ArrowPt, tolerance: number): DocArrow | null {
  const arrows = doc.arrows;
  if (!arrows?.length) return null;
  let best: DocArrow | null = null;
  let bestD = Infinity;
  for (let i = arrows.length - 1; i >= 0; i--) {
    const arrow = arrows[i]!;
    const route = arrowRoute(doc, arrow);
    const d = routeDistance(route, p);
    const hitTol = Math.max(tolerance, arrowWidth(arrow) / 2 + 4);
    if (d <= hitTol && d < bestD) {
      bestD = d;
      best = arrow;
    }
    if (arrow.label) {
      const lw = Math.max(36, arrow.label.length * 7 + 12);
      if (Math.abs(p.x - route.mid.x) <= lw / 2 && Math.abs(p.y - route.mid.y) <= 12) {
        return arrow;
      }
    }
  }
  return best;
}

export function headShape(head: ArrowHead, from: ArrowPt, tip: ArrowPt, len: number): HeadShape | null {
  if (head === 'none') return null;
  const ang = Math.atan2(tip.y - from.y, tip.x - from.x);
  if (!Number.isFinite(ang)) return null;
  const dx = Math.cos(ang), dy = Math.sin(ang);
  const wing = (sign: number): ArrowPt => ({
    x: tip.x - len * Math.cos(ang + sign * ARROW_HALF_ANGLE),
    y: tip.y - len * Math.sin(ang + sign * ARROW_HALF_ANGLE),
  });
  if (head === 'triangle') return { kind: 'poly', pts: [tip, wing(-1), wing(1)], closed: true, fill: true };
  if (head === 'open') return { kind: 'poly', pts: [wing(-1), tip, wing(1)], closed: false, fill: false };
  if (head === 'circle') {
    const r = len * 0.42;
    return { kind: 'circle', c: { x: tip.x - dx * r, y: tip.y - dy * r }, r };
  }
  const half = len * 0.45;
  const m = { x: tip.x - dx * len, y: tip.y - dy * len };
  return {
    kind: 'poly',
    pts: [tip, { x: m.x - dy * half, y: m.y + dx * half }, { x: tip.x - dx * len * 2, y: tip.y - dy * len * 2 }, { x: m.x + dy * half, y: m.y - dx * half }],
    closed: true,
    fill: true,
  };
}

export function drawArrow(
  ctx: CanvasRenderingContext2D,
  doc: DocState,
  arrow: DocArrow,
  opts?: { selected?: boolean; headScale?: number; labelBg?: string },
): void {
  const route = arrowRoute(doc, arrow);
  const color = arrowColor(arrow);
  const style = arrow.lineStyle ?? 'solid';
  const width = arrowWidth(arrow);
  const selected = Boolean(opts?.selected);
  const hs = opts?.headScale ?? 1;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width + (selected ? 1 : 0);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.setLineDash(style === 'dashed' ? [7, 5] : style === 'dotted' ? [2, 4] : []);
  ctx.beginPath();
  if (route.path.kind === 'curve') {
    const b = route.path.b;
    ctx.moveTo(b.p0.x, b.p0.y);
    ctx.bezierCurveTo(b.p1.x, b.p1.y, b.p2.x, b.p2.y, b.p3.x, b.p3.y);
  } else {
    const pts = route.path.pts;
    ctx.moveTo(pts[0]!.x, pts[0]!.y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  const heads = arrowHeads(arrow);
  const len = headLen(width) / Math.max(0.25, hs);
  for (const shape of [
    headShape(heads.end, route.end.from, route.end.tip, len),
    headShape(heads.start, route.start.from, route.start.tip, len),
  ]) {
    if (!shape) continue;
    ctx.beginPath();
    if (shape.kind === 'circle') {
      ctx.arc(shape.c.x, shape.c.y, shape.r, 0, Math.PI * 2);
    } else {
      ctx.moveTo(shape.pts[0]!.x, shape.pts[0]!.y);
      for (let i = 1; i < shape.pts.length; i++) ctx.lineTo(shape.pts[i]!.x, shape.pts[i]!.y);
      if (shape.closed) ctx.closePath();
    }
    if (shape.kind === 'circle' || shape.fill) {
      ctx.fillStyle = color;
      ctx.fill();
    } else {
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.stroke();
    }
  }

  if (arrow.label) {
    const mx = route.mid.x, my = route.mid.y;
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = ctx.measureText(arrow.label).width + 12;
    ctx.fillStyle = opts?.labelBg ?? (doc.matte && doc.matte !== 'rgba(0,0,0,0)' ? doc.matte : '#ffffff');
    ctx.beginPath();
    ctx.roundRect(mx - w / 2, my - 10, w, 20, 4);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.fillText(arrow.label, mx, my + 0.5);
  }
  ctx.restore();
}

export function arrowRoutesBounds(doc: DocState): { x: number; y: number; w: number; h: number } | null {
  const arrows = doc.arrows;
  if (!arrows?.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const arrow of arrows) {
    const route = arrowRoute(doc, arrow);
    const pad = Math.max(28, arrowWidth(arrow) * 2 + headLen(arrowWidth(arrow)) + (arrow.label ? 24 : 0));
    const pts = routeSamples(route, 24);
    for (const p of pts) {
      x0 = Math.min(x0, p.x - pad);
      y0 = Math.min(y0, p.y - pad);
      x1 = Math.max(x1, p.x + pad);
      y1 = Math.max(y1, p.y + pad);
    }
    x0 = Math.min(x0, route.mid.x - 100);
    x1 = Math.max(x1, route.mid.x + 100);
    y0 = Math.min(y0, route.mid.y - 20);
    y1 = Math.max(y1, route.mid.y + 20);
  }
  if (!Number.isFinite(x0) || x1 <= x0 || y1 <= y0) return null;
  const rx = Math.max(0, Math.floor(x0));
  const ry = Math.max(0, Math.floor(y0));
  const rw = Math.max(1, Math.min(doc.width - rx, Math.ceil(x1) - rx));
  const rh = Math.max(1, Math.min(doc.height - ry, Math.ceil(y1) - ry));
  return rw > 0 && rh > 0 ? { x: rx, y: ry, w: rw, h: rh } : null;
}

/** Rasterize all arrows of `doc` into a tightly bounded canvas at `scale`. */
export function renderArrowsLayerCanvas(
  doc: DocState,
  scale = 1,
): { canvas: HTMLCanvasElement; x: number; y: number; scaleX: number; scaleY: number } | null {
  if (!doc.arrows?.length) return null;
  const b = arrowRoutesBounds(doc);
  if (!b) return null;
  const maxSide = 4096;
  const maxPixels = 8_000_000;
  let effScale = Math.max(0.25, Math.min(2, scale));
  if (b.w * effScale > maxSide) effScale = maxSide / b.w;
  if (b.h * effScale > maxSide) effScale = Math.min(effScale, maxSide / b.h);
  if (b.w * b.h * effScale * effScale > maxPixels) {
    effScale = Math.sqrt(maxPixels / (b.w * b.h));
  }
  const cw = Math.max(1, Math.ceil(b.w * effScale));
  const ch = Math.max(1, Math.ceil(b.h * effScale));
  const canvas = newReadableCanvas(cw, ch);
  const c = ctx2d(canvas);
  c.scale(effScale, effScale);
  c.translate(-b.x, -b.y);
  for (const arrow of doc.arrows) {
    drawArrow(c, doc, arrow);
  }
  return { canvas, x: b.x, y: b.y, scaleX: 1 / effScale, scaleY: 1 / effScale };
}

export function arrowsRenderKey(doc: DocState): string {
  const arrows = doc.arrows;
  if (!arrows?.length) return '';
  const attached = new Set<number>();
  for (const a of arrows) {
    if (a.from.layerId !== undefined) attached.add(a.from.layerId);
    if (a.to.layerId !== undefined) attached.add(a.to.layerId);
  }
  const layerSig: string[] = [];
  for (const l of doc.layers) {
    if (attached.has(l.id)) {
      const r = rasterRef(l);
      layerSig.push(`${l.id}:${l.visible ? 1 : 0}:${l.x},${l.y},${l.scaleX},${l.scaleY},${l.rotation},${r.width}x${r.height}`);
    }
  }
  return `${JSON.stringify(arrows)}|${layerSig.join(';')}`;
}

export function cloneEndpoint(ep: ArrowEndpoint): ArrowEndpoint {
  return {
    ...(ep.layerId !== undefined ? { layerId: ep.layerId } : {}),
    ...(ep.anchor ? { anchor: { x: ep.anchor.x, y: ep.anchor.y } } : {}),
    x: ep.x,
    y: ep.y,
  };
}

export function cloneArrow(a: DocArrow): DocArrow {
  return {
    id: a.id,
    from: cloneEndpoint(a.from),
    to: cloneEndpoint(a.to),
    ...(a.connector ? { connector: a.connector } : {}),
    ...(a.lineStyle ? { lineStyle: a.lineStyle } : {}),
    ...(a.startArrow ? { startArrow: a.startArrow } : {}),
    ...(a.endArrow ? { endArrow: a.endArrow } : {}),
    ...(a.color !== undefined ? { color: a.color } : {}),
    ...(a.width !== undefined ? { width: a.width } : {}),
    ...(a.label !== undefined ? { label: a.label } : {}),
    ...(a.waypoints?.length ? { waypoints: a.waypoints.map((p) => ({ x: p.x, y: p.y })) } : {}),
    ...(a.labelOffset ? { labelOffset: { x: a.labelOffset.x, y: a.labelOffset.y } } : {}),
  };
}

export function cloneArrows(arrows: readonly DocArrow[] | undefined): DocArrow[] {
  return (arrows ?? []).map(cloneArrow);
}

function normEndpoint(raw: unknown): ArrowEndpoint | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Partial<ArrowEndpoint>;
  if (typeof r.x !== 'number' || !Number.isFinite(r.x) || typeof r.y !== 'number' || !Number.isFinite(r.y)) return null;
  if (r.layerId !== undefined && (!Number.isSafeInteger(r.layerId) || r.layerId < 1)) return null;
  let anchor: ArrowAnchor | undefined;
  if (r.anchor !== undefined) {
    if (typeof r.anchor !== 'object' || r.anchor === null) return null;
    const ax = r.anchor.x, ay = r.anchor.y;
    if (typeof ax !== 'number' || !Number.isFinite(ax) || typeof ay !== 'number' || !Number.isFinite(ay)) return null;
    anchor = { x: Math.max(0, Math.min(1, ax)), y: Math.max(0, Math.min(1, ay)) };
  }
  return {
    ...(r.layerId !== undefined ? { layerId: r.layerId } : {}),
    ...(anchor ? { anchor } : {}),
    x: r.x,
    y: r.y,
  };
}

export function normalizeArrows(raw: unknown): DocArrow[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_ARROWS_PER_PAGE) return null;
  const out: DocArrow[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return null;
    const r = item as Partial<DocArrow>;
    if (typeof r.id !== 'string' || !r.id || seen.has(r.id)) return null;
    seen.add(r.id);
    const from = normEndpoint(r.from);
    const to = normEndpoint(r.to);
    if (!from || !to) return null;
    if (r.connector !== undefined && !(CONNECTOR_STYLES as readonly string[]).includes(r.connector)) return null;
    if (r.lineStyle !== undefined && !(ARROW_LINE_STYLES as readonly string[]).includes(r.lineStyle)) return null;
    if (r.startArrow !== undefined && !(ARROW_HEADS as readonly string[]).includes(r.startArrow)) return null;
    if (r.endArrow !== undefined && !(ARROW_HEADS as readonly string[]).includes(r.endArrow)) return null;
    if (r.color !== undefined && typeof r.color !== 'string') return null;
    if (r.width !== undefined && (typeof r.width !== 'number' || !Number.isFinite(r.width) || r.width < 0.25 || r.width > 32)) return null;
    if (r.label !== undefined && typeof r.label !== 'string') return null;
    let waypoints: ArrowAnchor[] | undefined;
    if (r.waypoints !== undefined) {
      if (!Array.isArray(r.waypoints) || r.waypoints.length > MAX_WAYPOINTS) return null;
      waypoints = [];
      for (const wp of r.waypoints) {
        if (typeof wp !== 'object' || wp === null) return null;
        const wx = (wp as ArrowAnchor).x, wy = (wp as ArrowAnchor).y;
        if (typeof wx !== 'number' || !Number.isFinite(wx) || typeof wy !== 'number' || !Number.isFinite(wy)) return null;
        waypoints.push({ x: wx, y: wy });
      }
    }
    let labelOffset: ArrowAnchor | undefined;
    if (r.labelOffset !== undefined) {
      if (typeof r.labelOffset !== 'object' || r.labelOffset === null) return null;
      const lx = r.labelOffset.x, ly = r.labelOffset.y;
      if (typeof lx !== 'number' || !Number.isFinite(lx) || typeof ly !== 'number' || !Number.isFinite(ly)) return null;
      labelOffset = { x: lx, y: ly };
    }
    out.push({
      id: r.id,
      from,
      to,
      ...(r.connector ? { connector: r.connector } : {}),
      ...(r.lineStyle ? { lineStyle: r.lineStyle } : {}),
      ...(r.startArrow ? { startArrow: r.startArrow } : {}),
      ...(r.endArrow ? { endArrow: r.endArrow } : {}),
      ...(r.color !== undefined ? { color: r.color } : {}),
      ...(r.width !== undefined ? { width: r.width } : {}),
      ...(r.label !== undefined ? { label: r.label.slice(0, 200) } : {}),
      ...(waypoints?.length ? { waypoints } : {}),
      ...(labelOffset ? { labelOffset } : {}),
    });
  }
  return out;
}
