import { ctx2d, newCanvas } from './canvas';

/**
 * Contours of a mask, by marching squares.
 *
 * A selection is pixels, not a path, so the marching-ants border has to be
 * recovered from them. Marching squares walks every 2x2 window of the mask and
 * emits the boundary for whichever of the sixteen inside/outside patterns it
 * sees, which puts every endpoint on the half-pixel grid between pixels. That
 * regularity is the whole trick: two neighbouring cells that both have the
 * boundary crossing a shared edge land on the same coordinate without either
 * of them rounding, so the segments chain.
 *
 * A pixel grid has no diagonal, so the two patterns where inside corners touch
 * only at a point — cases 5 and 10 — are genuinely ambiguous. Each inside
 * corner gets its own little boundary instead of the two being joined, which
 * keeps separate blobs separate and never invents a connection the image does
 * not have.
 */
export function traceMask(mask: HTMLCanvasElement, maxSide = 1024): number[][] {
  // Measured from a capped copy. The ants are drawn a few display pixels wide,
  // so a contour traced at 1024 is indistinguishable from one traced at 6000,
  // and this is the difference between a border that retraces instantly and
  // one that stalls the frame it appears on.
  const r = Math.min(1, maxSide / Math.max(mask.width, mask.height));
  const w = Math.max(2, Math.round(mask.width * r));
  const h = Math.max(2, Math.round(mask.height * r));
  const small = newCanvas(w, h);
  const c = ctx2d(small);
  c.drawImage(mask, 0, 0, w, h);
  const loops = marchingSquares(c.getImageData(0, 0, w, h).data, w, h, 128);

  if (r >= 1) return loops;
  const s = 1 / r;
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) loop[i] = loop[i]! * s;
  }
  return loops;
}

/** Every closed contour in `rgba`, as flat `[x0, y0, x1, y1, …]` arrays. */
function marchingSquares(rgba: Uint8ClampedArray, w: number, h: number, threshold: number): number[][] {
  // Endpoints live on half-pixel coordinates, so they are keyed as integers on
  // a grid twice the mask's size. One row of that grid is `2w + 2` wide, which
  // leaves room for the right-hand edge at 2w.
  const stride = 2 * w + 2;
  const inside = (x: number, y: number): boolean => rgba[(y * w + x) * 4 + 3]! >= threshold;

  // Adjacency instead of a direction table. Following an undirected graph is
  // the same answer as walking a directed one and cannot come out inside-out
  // if a case is written down the wrong way round.
  const adj = new Map<number, number[]>();
  const link = (a: number, b: number): void => {
    const la = adj.get(a);
    if (la) la.push(b);
    else adj.set(a, [b]);
  };

  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      let bits = 0;
      if (inside(x, y)) bits |= 1;
      if (inside(x + 1, y)) bits |= 2;
      if (inside(x + 1, y + 1)) bits |= 4;
      if (inside(x, y + 1)) bits |= 8;
      if (bits === 0 || bits === 15) continue;

      const top = (y * 2) * stride + (x * 2 + 1);
      const right = (y * 2 + 1) * stride + (x * 2 + 2);
      const bottom = (y * 2 + 2) * stride + (x * 2 + 1);
      const left = (y * 2 + 1) * stride + (x * 2);

      for (const [a, b] of SEGMENTS[bits]!) {
        const ka = a === 0 ? top : a === 1 ? right : a === 2 ? bottom : left;
        const kb = b === 0 ? top : b === 1 ? right : b === 2 ? bottom : left;
        link(ka, kb);
        link(kb, ka);
      }
    }
  }

  const out: number[][] = [];
  for (const [start, list] of adj) {
    // Consuming from `list` in place is what keeps the outer walk finite; the
    // map itself keeps the same array objects throughout.
    while (list.length) {
      const loop: number[] = [];
      let cur = start;
      for (;;) {
        const links = adj.get(cur);
        if (!links || !links.length) break;
        const next = links.pop()!;
        unlink(adj, next, cur);
        loop.push((cur % stride) / 2, Math.floor(cur / stride) / 2);
        cur = next;
      }
      // The walk ends when the loop closes, so the point it closed on has to be
      // written once more or the contour is left open at the seam.
      loop.push((cur % stride) / 2, Math.floor(cur / stride) / 2);
      if (loop.length >= 8) out.push(loop);
    }
  }
  return out;
}

/** Opposite of `link`, for one endpoint. */
function unlink(adj: Map<number, number[]>, from: number, to: number): void {
  const list = adj.get(from);
  if (!list) return;
  const i = list.indexOf(to);
  if (i >= 0) list.splice(i, 1);
}

/**
 * Which edges of a cell its boundary crosses, by corner pattern.
 *
 * The index is read as `tl + 2*tr + 4*br + 8*bl` and the values are edges as
 * `0 = top, 1 = right, 2 = bottom, 3 = left`. An inside corner is always
 * bounded by the two edges meeting at it, so each case is just that corner's
 * pair — except 5 and 10, where two opposite corners are inside and the cell
 * carries two separate boundaries.
 */
const SEGMENTS: readonly (readonly (readonly [number, number])[])[] = [
  [], // 0
  [[0, 3]], // 1  top-left
  [[0, 1]], // 2  top-right
  [[3, 1]], // 3
  [[1, 2]], // 4  bottom-right
  [[0, 3], [1, 2]], // 5
  [[0, 2]], // 6
  [[2, 3]], // 7
  [[2, 3]], // 8  bottom-left
  [[0, 2]], // 9
  [[0, 1], [2, 3]], // 10
  [[1, 2]], // 11
  [[3, 1]], // 12
  [[0, 1]], // 13
  [[0, 3]], // 14
  [], // 15
];
