/**
 * The brush outline that follows the pointer over the canvas, at the tip's
 * diameter, so it marks where a stroke will reach.
 *
 * A floating element rather than something drawn into the canvas overlay, so
 * following the pointer costs a transform and never a redraw of the document.
 * It is two strokes, dark under light, so it reads on any picture.
 */

/** The outline to draw, in screen pixels. */
export interface CursorOutline {
  /** Diameter across the tip's angle and along it. */
  width: number;
  height: number;
  /** Radians, clockwise on screen. */
  angle: number;
  /** A whole-pixel square instead of a disc (pixel brush, Block eraser). */
  square: boolean;
  /** A feather tip's solid core, drawn dashed inside the outline. */
  core?: number;
}

/** Below this the outline is too small to aim with, so a crosshair joins it. */
const CROSSHAIR_BELOW = 12;

const root = document.createElement('div');
root.className = 'brush-cursor';
root.hidden = true;
root.setAttribute('aria-hidden', 'true');
let x = 0;
let y = 0;
let shown: CursorOutline | null = null;

// Capture: the viewport's own pointer handlers ask for the outline from
// inside the same event, and by then the position here is already current.
document.addEventListener('pointermove', (e) => {
  x = e.clientX;
  y = e.clientY;
  if (shown) place();
}, { capture: true, passive: true });

function place(): void {
  root.style.transform = `translate(${x}px, ${y}px)`;
}

const NS = 'http://www.w3.org/2000/svg';

function shape(o: CursorOutline, w: number, h: number, cls: string, dash?: boolean): SVGElement {
  const s = document.createElementNS(NS, o.square ? 'rect' : 'ellipse');
  if (o.square) {
    s.setAttribute('x', String(-w / 2));
    s.setAttribute('y', String(-h / 2));
    s.setAttribute('width', String(w));
    s.setAttribute('height', String(h));
  } else {
    s.setAttribute('rx', String(w / 2));
    s.setAttribute('ry', String(h / 2));
  }
  s.setAttribute('class', cls);
  if (dash) s.setAttribute('stroke-dasharray', '3 3');
  return s;
}

/** Show `o` at the pointer, or hide the outline with null. */
export function setBrushCursor(o: CursorOutline | null): void {
  if (!o || !(o.width > 0) || !(o.height > 0)) {
    if (shown) {
      shown = null;
      root.hidden = true;
      document.body.classList.remove('brush-cursor-on');
    }
    return;
  }
  if (!root.isConnected) document.body.appendChild(root);
  const same = shown && shown.width === o.width && shown.height === o.height && shown.angle === o.angle
    && shown.square === o.square && shown.core === o.core;
  shown = o;
  root.hidden = false;
  document.body.classList.add('brush-cursor-on');
  place();
  if (same) return;
  const pad = 3;
  const half = Math.ceil(Math.max(o.width, o.height) / 2) + pad;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', String(half * 2));
  svg.setAttribute('height', String(half * 2));
  svg.setAttribute('viewBox', `${-half} ${-half} ${half * 2} ${half * 2}`);
  svg.style.left = `${-half}px`;
  svg.style.top = `${-half}px`;
  const g = document.createElementNS(NS, 'g');
  if (o.angle) g.setAttribute('transform', `rotate(${(o.angle * 180) / Math.PI})`);
  g.append(shape(o, o.width, o.height, 'under'), shape(o, o.width, o.height, 'over'));
  if (o.core && o.core > 2 && o.core < o.width - 2) {
    const k = o.core / o.width;
    g.append(shape(o, o.core, o.height * k, 'under'), shape(o, o.core, o.height * k, 'over', true));
  }
  svg.appendChild(g);
  if (Math.min(o.width, o.height) < CROSSHAIR_BELOW) {
    const cross = document.createElementNS(NS, 'path');
    const a = Math.max(5, half - pad);
    cross.setAttribute('d', `M${-a} 0H-2M2 0H${a}M0 ${-a}V-2M0 2V${a}`);
    const under = cross.cloneNode() as SVGElement;
    under.setAttribute('class', 'under');
    cross.setAttribute('class', 'over');
    svg.append(under, cross);
  }
  root.replaceChildren(svg);
}
