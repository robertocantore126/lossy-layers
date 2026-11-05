import { CURVE_LINE, curvePoints, curveSpec, curveTable, type CurvePoint } from '../core/curve';
import { button, el } from './controls';

const SIZE = 256;

/**
 * One curve, drawn: click to add a point, drag it to shape the curve, drag it
 * off the graph or double-click it to remove it. The two ends only move
 * vertically, as in Photoshop, so every input value keeps an output.
 */
export function curveGraph(value: string, onInput: (v: string) => void, onCommit?: () => void): HTMLElement {
  const wrap = el('div', 'curvegraph');
  const c = el('canvas', 'curvecanvas');
  c.width = SIZE;
  c.height = SIZE;
  c.tabIndex = 0;
  c.setAttribute('aria-label', 'Curve from 0,0 to 255,255');
  let points = curvePoints(value);
  let drag = -1;

  const px = (x: number): number => (x / 255) * (SIZE - 1);
  const py = (y: number): number => (SIZE - 1) - (y / 255) * (SIZE - 1);

  const draw = (): void => {
    const g = c.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, SIZE, SIZE);
    const ink = getComputedStyle(c).color || '#999';
    g.strokeStyle = 'rgba(127,127,127,.3)';
    g.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const q = Math.round((SIZE - 1) * (i / 4)) + 0.5;
      g.beginPath();
      g.moveTo(q, 0);
      g.lineTo(q, SIZE);
      g.moveTo(0, q);
      g.lineTo(SIZE, q);
      g.stroke();
    }
    g.setLineDash([4, 4]);
    g.beginPath();
    g.moveTo(0, SIZE - 1);
    g.lineTo(SIZE - 1, 0);
    g.stroke();
    g.setLineDash([]);
    const t = curveTable(curveSpec(points));
    g.strokeStyle = ink;
    g.lineWidth = 2;
    g.beginPath();
    for (let x = 0; x < 256; x++) {
      const qx = px(x), qy = py(t[x]!);
      if (x === 0) g.moveTo(qx, qy);
      else g.lineTo(qx, qy);
    }
    g.stroke();
    g.fillStyle = ink;
    for (const p of points) {
      g.beginPath();
      g.arc(px(p.x), py(p.y), 4, 0, Math.PI * 2);
      g.fill();
    }
  };

  const at = (e: { clientX: number; clientY: number }): CurvePoint => {
    const r = c.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / (r.width || 1)) * 255,
      y: (1 - (e.clientY - r.top) / (r.height || 1)) * 255,
    };
  };

  const nearest = (q: CurvePoint): number => {
    let best = -1, dist = 14;
    points.forEach((p, i) => {
      const d = Math.hypot(px(p.x) - px(q.x), py(p.y) - py(q.y));
      if (d <= dist) {
        dist = d;
        best = i;
      }
    });
    return best;
  };

  const commit = (): void => {
    drag = -1;
    onInput(curveSpec(points));
    onCommit?.();
  };

  const move = (q: CurvePoint): void => {
    if (drag < 0) return;
    const p = points[drag]!;
    const end = points.length - 1;
    // Between its neighbours, and the ends stay at 0 and 255.
    p.x = drag === 0 ? 0 : drag === end ? 255
      : Math.min(points[drag + 1]!.x - 1, Math.max(points[drag - 1]!.x + 1, Math.round(q.x)));
    p.y = Math.round(Math.min(255, Math.max(0, q.y)));
    draw();
    onInput(curveSpec(points));
  };

  c.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const q = at(e);
    let i = nearest(q);
    if (i < 0) {
      const desired = Math.round(Math.min(254, Math.max(1, q.x)));
      const occupied = new Set(points.map((p) => p.x));
      let x = -1;
      for (let distance = 0; distance <= 253 && x < 0; distance++) {
        const left = desired - distance, right = desired + distance;
        if (left >= 1 && !occupied.has(left)) x = left;
        else if (right <= 254 && !occupied.has(right)) x = right;
      }
      if (x < 0) return;
      const added: CurvePoint = { x, y: Math.round(Math.min(255, Math.max(0, q.y))) };
      points.push(added);
      points.sort((a, b) => a.x - b.x);
      i = points.indexOf(added);
    }
    drag = i;
    c.setPointerCapture(e.pointerId);
    c.focus();
    move(q);
  });

  c.addEventListener('pointermove', (e) => {
    if (drag >= 0) move(at(e));
  });

  c.addEventListener('pointerup', (e) => {
    if (drag < 0) return;
    const r = c.getBoundingClientRect();
    const out = e.clientX < r.left - 24 || e.clientX > r.right + 24 || e.clientY < r.top - 24 || e.clientY > r.bottom + 24;
    if (out && drag > 0 && drag < points.length - 1) {
      points.splice(drag, 1);
      drag = -1;
      draw();
    }
    commit();
  });

  c.addEventListener('pointercancel', commit);

  c.addEventListener('dblclick', (e) => {
    const i = nearest(at(e));
    if (i <= 0 || i >= points.length - 1) return;
    points.splice(i, 1);
    draw();
    commit();
  });

  draw();
  wrap.append(c, button('Reset', () => {
    points = curvePoints(CURVE_LINE);
    draw();
    commit();
  }, 'chip', 'Straight line'));
  return wrap;
}

/** The graph under a label, for panels that build their own rows. */
export function curveField(
  label: string,
  value: string,
  onInput: (v: string) => void,
  onCommit?: () => void,
): HTMLElement {
  const field = el('div', 'field');
  field.appendChild(el('span', 'sign', label));
  const graph = curveGraph(value, onInput, onCommit);
  field.appendChild(graph);
  return field;
}
