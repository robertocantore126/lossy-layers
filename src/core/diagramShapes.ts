import type { TextShapeData, TextShapeKind } from './types';

/**
 * Vector diagram / flowchart / container shapes, modeled after R-node's
 * `diagramShapes.ts` + base freeform shapes. Used both on Canvas2D when
 * rendering live shape-text containers and as SVG icons in the Quick Insert picker.
 */
export type PathCmd =
  | ['M', number, number]
  | ['L', number, number]
  | ['C', number, number, number, number, number, number]
  | ['Z'];

export const TEXT_SHAPE_KINDS: readonly TextShapeKind[] = [
  'rounded',
  'rect',
  'capsule',
  'ellipse',
  'circle',
  'diamond',
  'hexagon',
  'triangle',
  'parallelogram',
  'process',
  'document',
  'cylinder',
  'note',
  'callout',
  'cloud',
  'star',
  'arrowRight',
  'doubleArrow',
  'trapezoid',
  'step',
  'octagon',
] as const;

export const SHAPE_LABELS: Record<TextShapeKind, string> = {
  rounded: 'Rounded Box',
  rect: 'Rectangle',
  capsule: 'Capsule',
  ellipse: 'Ellipse',
  circle: 'Circle',
  diamond: 'Diamond',
  hexagon: 'Hexagon',
  triangle: 'Triangle',
  parallelogram: 'Parallelogram',
  process: 'Process',
  document: 'Document',
  cylinder: 'Cylinder',
  note: 'Note',
  callout: 'Callout',
  cloud: 'Cloud',
  star: 'Star',
  arrowRight: 'Arrow',
  doubleArrow: 'Double Arrow',
  trapezoid: 'Trapezoid',
  step: 'Step (Chevron)',
  octagon: 'Octagon',
};

export const DEFAULT_SHAPE_SIZES: Record<TextShapeKind, { w: number; h: number }> = {
  rounded: { w: 170, h: 88 },
  rect: { w: 170, h: 88 },
  capsule: { w: 170, h: 72 },
  ellipse: { w: 170, h: 96 },
  circle: { w: 128, h: 128 },
  diamond: { w: 156, h: 112 },
  hexagon: { w: 170, h: 96 },
  triangle: { w: 150, h: 120 },
  parallelogram: { w: 176, h: 88 },
  process: { w: 176, h: 88 },
  document: { w: 170, h: 100 },
  cylinder: { w: 140, h: 120 },
  note: { w: 170, h: 100 },
  callout: { w: 176, h: 104 },
  cloud: { w: 184, h: 116 },
  star: { w: 140, h: 140 },
  arrowRight: { w: 180, h: 88 },
  doubleArrow: { w: 186, h: 88 },
  trapezoid: { w: 170, h: 88 },
  step: { w: 176, h: 88 },
  octagon: { w: 144, h: 104 },
};

export function isTextShapeKind(v: unknown): v is TextShapeKind {
  return typeof v === 'string' && (TEXT_SHAPE_KINDS as readonly string[]).includes(v);
}

/** WCAG contrast luminance check: returns dark or white ink for legible text over `hex`. */
export function readableOn(hex: string): string {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{3}([0-9a-f]{3})?([0-9a-f]{2})?$/i.test(clean)) return '#1e293b';
  const full = clean.length === 3
    ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
    : clean.slice(0, 6);
  const n = parseInt(full, 16);
  const srgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  const L = 0.2126 * srgb[0]! + 0.7152 * srgb[1]! + 0.0722 * srgb[2]!;
  return L > 0.36 ? '#1e293b' : '#ffffff';
}

const K = 0.5522847498;

function ellipseCmds(cx: number, cy: number, rx: number, ry: number): PathCmd[] {
  return [
    ['M', cx - rx, cy],
    ['C', cx - rx, cy - ry * K, cx - rx * K, cy - ry, cx, cy - ry],
    ['C', cx + rx * K, cy - ry, cx + rx, cy - ry * K, cx + rx, cy],
    ['C', cx + rx, cy + ry * K, cx + rx * K, cy + ry, cx, cy + ry],
    ['C', cx - rx * K, cy + ry, cx - rx, cy + ry * K, cx - rx, cy],
    ['Z'],
  ];
}

function roundedRectCmds(x: number, y: number, w: number, h: number, r: number): PathCmd[] {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  if (rad <= 0.01) return poly([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
  const k = rad * K;
  return [
    ['M', x + rad, y],
    ['L', x + w - rad, y],
    ['C', x + w - rad + k, y, x + w, y + rad - k, x + w, y + rad],
    ['L', x + w, y + h - rad],
    ['C', x + w, y + h - rad + k, x + w - rad + k, y + h, x + w - rad, y + h],
    ['L', x + rad, y + h],
    ['C', x + rad - k, y + h, x, y + h - rad + k, x, y + h - rad],
    ['L', x, y + rad],
    ['C', x, y + rad - k, x + rad - k, y, x + rad, y],
    ['Z'],
  ];
}

function poly(pts: [number, number][]): PathCmd[] {
  return [['M', pts[0]![0], pts[0]![1]], ...pts.slice(1).map(([px, py]): PathCmd => ['L', px, py]), ['Z']];
}

export function diagramShapePath(shape: TextShapeKind, x: number, y: number, w: number, h: number): { outline: PathCmd[]; detail: PathCmd[] } {
  switch (shape) {
    case 'rect':
      return { outline: poly([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]), detail: [] };
    case 'rounded':
      return { outline: roundedRectCmds(x, y, w, h, Math.min(14, Math.min(w, h) * 0.22)), detail: [] };
    case 'capsule':
      return { outline: roundedRectCmds(x, y, w, h, Math.min(w, h) / 2), detail: [] };
    case 'circle':
    case 'ellipse':
      return { outline: ellipseCmds(x + w / 2, y + h / 2, w / 2, h / 2), detail: [] };
    case 'diamond':
      return { outline: poly([[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]]), detail: [] };
    case 'hexagon': {
      const s = Math.min(w * 0.22, h * 0.5, 24);
      return {
        outline: poly([[x + s, y], [x + w - s, y], [x + w, y + h / 2], [x + w - s, y + h], [x + s, y + h], [x, y + h / 2]]),
        detail: [],
      };
    }
    case 'triangle':
      return { outline: poly([[x + w / 2, y], [x + w, y + h], [x, y + h]]), detail: [] };
    case 'parallelogram': {
      const s = Math.min(w * 0.2, h * 0.5, 22);
      return { outline: poly([[x + s, y], [x + w, y], [x + w - s, y + h], [x, y + h]]), detail: [] };
    }
    case 'process': {
      const b = Math.min(w * 0.1, 16);
      return {
        outline: poly([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]),
        detail: [['M', x + b, y], ['L', x + b, y + h], ['M', x + w - b, y], ['L', x + w - b, y + h]],
      };
    }
    case 'document': {
      const a = h * 0.1;
      return {
        outline: [
          ['M', x, y],
          ['L', x + w, y],
          ['L', x + w, y + h - a],
          ['C', x + w * 0.6, y + h - a * 3, x + w * 0.4, y + h + a, x, y + h - a],
          ['Z'],
        ],
        detail: [],
      };
    }
    case 'cylinder': {
      const ry = Math.min(15, h / 4), rx = w / 2, cx = x + w / 2;
      const top = y + ry, bottom = y + h - ry;
      return {
        outline: [
          ['M', x, top],
          ['C', x, top - ry * K, cx - rx * K, y, cx, y],
          ['C', cx + rx * K, y, x + w, top - ry * K, x + w, top],
          ['L', x + w, bottom],
          ['C', x + w, bottom + ry * K, cx + rx * K, y + h, cx, y + h],
          ['C', cx - rx * K, y + h, x, bottom + ry * K, x, bottom],
          ['Z'],
        ],
        detail: [
          ['M', x, top],
          ['C', x, top + ry * K, cx - rx * K, top + ry, cx, top + ry],
          ['C', cx + rx * K, top + ry, x + w, top + ry * K, x + w, top],
        ],
      };
    }
    case 'note': {
      const f = Math.min(16, w * 0.3, h * 0.3);
      return {
        outline: poly([[x, y], [x + w - f, y], [x + w, y + f], [x + w, y + h], [x, y + h]]),
        detail: [['M', x + w - f, y], ['L', x + w - f, y + f], ['L', x + w, y + f]],
      };
    }
    case 'callout': {
      const hb = h * 0.8;
      return {
        outline: poly([
          [x, y], [x + w, y], [x + w, y + hb], [x + w * 0.45, y + hb], [x + w * 0.22, y + h], [x + w * 0.27, y + hb], [x, y + hb],
        ]),
        detail: [],
      };
    }
    case 'cloud': {
      const X = (f: number): number => x + w * f;
      const Y = (f: number): number => y + h * f;
      return {
        outline: [
          ['M', X(0.25), Y(0.25)],
          ['C', X(0.05), Y(0.25), X(0), Y(0.5), X(0.16), Y(0.55)],
          ['C', X(0), Y(0.66), X(0.18), Y(0.9), X(0.31), Y(0.8)],
          ['C', X(0.4), Y(1), X(0.7), Y(1), X(0.8), Y(0.8)],
          ['C', X(1), Y(0.8), X(1), Y(0.6), X(0.875), Y(0.5)],
          ['C', X(1), Y(0.3), X(0.8), Y(0.1), X(0.625), Y(0.2)],
          ['C', X(0.5), Y(0.05), X(0.3), Y(0.05), X(0.25), Y(0.25)],
          ['Z'],
        ],
        detail: [],
      };
    }
    case 'star': {
      const cx = x + w / 2, cy = y + h / 2;
      const pts: [number, number][] = [];
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 1 : 0.42;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        pts.push([cx + (w / 2) * r * Math.cos(a), cy + (h / 2) * r * Math.sin(a)]);
      }
      return { outline: poly(pts), detail: [] };
    }
    case 'arrowRight': {
      const hl = Math.min(w * 0.32, h * 0.85), t = y + h * 0.22, b = y + h * 0.78;
      return {
        outline: poly([[x, t], [x + w - hl, t], [x + w - hl, y], [x + w, y + h / 2], [x + w - hl, y + h], [x + w - hl, b], [x, b]]),
        detail: [],
      };
    }
    case 'doubleArrow': {
      const hl = Math.min(w * 0.24, h * 0.85), t = y + h * 0.22, b = y + h * 0.78;
      return {
        outline: poly([
          [x, y + h / 2], [x + hl, y], [x + hl, t], [x + w - hl, t], [x + w - hl, y], [x + w, y + h / 2],
          [x + w - hl, y + h], [x + w - hl, b], [x + hl, b], [x + hl, y + h],
        ]),
        detail: [],
      };
    }
    case 'trapezoid': {
      const s = Math.min(w * 0.2, 22);
      return { outline: poly([[x + s, y], [x + w - s, y], [x + w, y + h], [x, y + h]]), detail: [] };
    }
    case 'step': {
      const s = Math.min(w * 0.22, h * 0.5, 22);
      return {
        outline: poly([[x, y], [x + w - s, y], [x + w, y + h / 2], [x + w - s, y + h], [x, y + h], [x + s, y + h / 2]]),
        detail: [],
      };
    }
    case 'octagon': {
      const c = Math.min(w, h) * 0.26;
      return {
        outline: poly([[x + c, y], [x + w - c, y], [x + w, y + c], [x + w, y + h - c], [x + w - c, y + h], [x + c, y + h], [x, y + h - c], [x, y + c]]),
        detail: [],
      };
    }
  }
}

/** Inner padding inside a shape box so text stays inside angled or curved edges. */
export function shapeInnerInsets(kind: TextShapeKind, w: number, h: number): { padX: number; padY: number; bottomBias?: number } {
  const padXBase = Math.max(12, Math.round(Math.min(20, w * 0.09)));
  const padYBase = Math.max(10, Math.round(Math.min(18, h * 0.12)));
  switch (kind) {
    case 'diamond':
      return { padX: Math.max(18, Math.round(w * 0.22)), padY: Math.max(14, Math.round(h * 0.2)) };
    case 'triangle':
      return { padX: Math.max(18, Math.round(w * 0.22)), padY: Math.max(14, Math.round(h * 0.26)), bottomBias: 0.18 };
    case 'star':
      return { padX: Math.max(20, Math.round(w * 0.26)), padY: Math.max(20, Math.round(h * 0.26)) };
    case 'circle':
    case 'ellipse':
      return { padX: Math.max(16, Math.round(w * 0.15)), padY: Math.max(12, Math.round(h * 0.16)) };
    case 'cloud':
      return { padX: Math.max(18, Math.round(w * 0.18)), padY: Math.max(14, Math.round(h * 0.18)) };
    case 'hexagon':
    case 'parallelogram':
    case 'trapezoid':
    case 'step':
    case 'octagon':
      return { padX: Math.max(16, Math.round(w * 0.16)), padY: padYBase };
    case 'process':
      return { padX: Math.max(18, Math.round(Math.min(w * 0.14, 24))), padY: padYBase };
    case 'cylinder':
      return { padX: padXBase, padY: Math.max(14, Math.round(Math.min(18, h / 4) + 6)) };
    case 'callout':
      return { padX: padXBase, padY: Math.max(10, Math.round(h * 0.12)), bottomBias: -0.1 };
    case 'arrowRight':
      return { padX: Math.max(14, Math.round(w * 0.14)), padY: Math.max(10, Math.round(h * 0.22)) };
    case 'doubleArrow':
      return { padX: Math.max(18, Math.round(w * 0.2)), padY: Math.max(10, Math.round(h * 0.22)) };
    default:
      return { padX: padXBase, padY: padYBase };
  }
}

export function tracePathCmds(
  ctx: Pick<CanvasRenderingContext2D, 'beginPath' | 'moveTo' | 'lineTo' | 'bezierCurveTo' | 'closePath'>,
  cmds: readonly PathCmd[],
): void {
  ctx.beginPath();
  for (const c of cmds) {
    if (c[0] === 'M') ctx.moveTo(c[1], c[2]);
    else if (c[0] === 'L') ctx.lineTo(c[1], c[2]);
    else if (c[0] === 'C') ctx.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
    else ctx.closePath();
  }
}

export function drawShapeContainer(
  ctx: CanvasRenderingContext2D,
  shape: TextShapeData,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const { outline, detail } = diagramShapePath(shape.kind, x, y, w, h);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  tracePathCmds(ctx, outline);
  if (shape.fill && shape.fill !== 'none' && shape.fill !== 'transparent') {
    ctx.fillStyle = shape.fill;
    ctx.fill();
  }
  const sw = Number.isFinite(shape.strokeWidth) ? Math.max(0, shape.strokeWidth) : 2;
  if (sw > 0 && shape.stroke && shape.stroke !== 'none' && shape.stroke !== 'transparent') {
    ctx.lineWidth = sw;
    ctx.strokeStyle = shape.stroke;
    ctx.stroke();
    if (detail.length > 0) {
      tracePathCmds(ctx, detail);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function pathCmdsToSvg(cmds: readonly PathCmd[], fmt = (n: number): string => n.toFixed(1).replace(/\.0$/, '')): string {
  return cmds
    .map((c) => (c[0] === 'Z' ? 'Z' : `${c[0]}${c.slice(1).map((n) => fmt(n as number)).join(' ')}`))
    .join(' ');
}
