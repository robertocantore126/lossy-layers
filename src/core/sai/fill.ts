/**
 * PaintTool SAI's bucket, as far as it matters next to its linework: the fill
 * does not stop where a line's antialiased edge begins, it keeps climbing that
 * edge up to the line's ridge (its centre), so nothing pale is left between
 * the fill and the line. From the sai.exe trace (docs/sai/sai_fill.py): a
 * pixel flows into a neighbour that is further from the seed than itself.
 *
 * SAI climbs the working layer's alpha. Lossy's fill reads a picture (the
 * layer, or its group, drawn as one) where a line may be dark ink over a
 * white sheet rather than alpha over nothing, so "further from the seed" is
 * measured on every premultiplied channel.
 *
 * Writing: SAI fills a layer of its own, under the lines. Here the fill may
 * land on the layer that holds the lines too, so each climbed pixel is
 * unmixed first. Taking the layer's pixel E as line ink L over what the seed
 * has (S), with coverage t = |E − S| / |L − S|, the fill F replaces S under
 * the ink: E + (F − S)(1 − t). Over an empty layer that is the fill laid
 * under the line; on a layer that holds no line it is the fill itself; and a
 * second fill swaps the colour of the first without a ring of the old one.
 */

export interface SaiFillInput {
  /** The picture the region is read from, straight RGBA, `w × h`. */
  ref: Uint8ClampedArray;
  /** The layer being filled, straight RGBA, `w × h`, written in place. */
  layer: Uint8ClampedArray;
  w: number;
  h: number;
  seedX: number;
  seedY: number;
  /** The seed-like area (the plain flood, with gap fill if any), 1 inside. */
  inside: Uint8Array;
  color: readonly [number, number, number];
  opacity: number;
  /** Per pixel 0..255, where the fill may land (a selection), or null for everywhere. */
  clip?: Uint8Array | null;
  /** How far, in pixels, a fill may climb past the seed-like area. */
  maxClimb?: number;
}

/**
 * Where SAI's bucket would land from the seed, and how much of each pixel
 * there is still open to it: the zone the fill and the zone airbrush share.
 */
export interface SaiZone {
  w: number;
  h: number;
  /** The zone's box, x1/y1 exclusive. */
  x0: number; y0: number; x1: number; y1: number;
  /** Per pixel of the box, 0..1: the part of the layer's pixel that is not line, so the paint may take it. */
  room: Float32Array;
  /** The layer's seed pixel, premultiplied 0..255: what the paint replaces under the lines. */
  seed: readonly [number, number, number, number];
}

const pm = (d: Uint8ClampedArray, i: number, c: number): number => (c === 3 ? d[i * 4 + 3]! : (d[i * 4 + c]! * d[i * 4 + 3]!) / 255);
// How much of each pixel is something drawn over the seed's colour: the
// least coverage c for which some colour X gives P = X·c + seed·(1 − c),
// per premultiplied channel (colour to alpha). Over nothing it is the
// alpha SAI climbs; over a fill or a sheet it is the line's coverage; and
// on a line's far side it stays at full, so the climb stops at the ridge.
const coverage = (d: Uint8ClampedArray, i: number, s: readonly number[]): number => {
  let c = 0;
  for (let k = 0; k < 4; k++) {
    const v = pm(d, i, k), z = s[k]!;
    const need = v > z + 1e-6 ? (v - z) / (255 - z) : v < z - 1e-6 ? (z - v) / z : 0;
    if (need > c) c = need;
  }
  return Math.min(1, c);
};

/** The zone from the seed, or null when the seed is outside it. `layer` is only read. */
export function saiZone(o: Omit<SaiFillInput, 'color' | 'opacity' | 'clip'>): SaiZone | null {
  const { ref, layer, w, h, inside } = o;
  const n = w * h, seed = o.seedY * w + o.seedX;
  if (o.seedX < 0 || o.seedY < 0 || o.seedX >= w || o.seedY >= h || !inside[seed]) return null;
  const maxClimb = o.maxClimb ?? 64;

  const refSeed = [pm(ref, seed, 0), pm(ref, seed, 1), pm(ref, seed, 2), pm(ref, seed, 3)];
  // On SAI's 8-bit steps, so a flat ridge is a plateau the climb stops on.
  const far = new Uint8Array(n);
  for (let i = 0; i < n; i++) far[i] = Math.round(coverage(ref, i, refSeed) * 255);

  // The climb: breadth first from the seed-like area, each step only to a
  // neighbour strictly further from the seed, so it stops at the ridge.
  const region = new Uint8Array(n); // 1 seed-like, 2 climbed
  const depth = new Uint16Array(n);
  let queue: number[] = [];
  for (let i = 0; i < n; i++) if (inside[i]) region[i] = 1;
  for (let i = 0; i < n; i++) {
    if (!region[i]) continue;
    const x = i % w;
    if ((x > 0 && !region[i - 1]) || (x < w - 1 && !region[i + 1]) || (i >= w && !region[i - w]) || (i + w < n && !region[i + w])) queue.push(i);
  }
  while (queue.length) {
    const next: number[] = [];
    for (const p of queue) {
      if (depth[p]! >= maxClimb) continue;
      const x = p % w;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) {
        if (q < 0 || q >= n || region[q] || !(far[q]! > far[p]!)) continue;
        region[q] = 2;
        depth[q] = depth[p]! + 1;
        next.push(q);
      }
    }
    queue = next;
  }

  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let i = 0; i < n; i++) {
    if (!region[i]) continue;
    const x = i % w, y = (i - x) / w;
    if (x < x0) x0 = x; if (x >= x1) x1 = x + 1; if (y < y0) y0 = y; if (y >= y1) y1 = y + 1;
  }
  if (x1 <= x0) return null;

  // Unmixed on the layer's own pixels: each one's coverage over what the
  // seed has there (S) is the ink kept, and the paint takes the rest.
  const S = [pm(layer, seed, 0), pm(layer, seed, 1), pm(layer, seed, 2), pm(layer, seed, 3)] as const;
  const bw = x1 - x0, room = new Float32Array(bw * (y1 - y0));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = y * w + x;
    if (region[i]) room[(y - y0) * bw + x - x0] = 1 - coverage(layer, i, S);
  }
  return { w, h, x0, y0, x1, y1, room, seed: S };
}

/**
 * Paints `F` into pixel `oi` of `out` with strength `k` (0..1 of the room
 * there), from the untouched pixel `bi` of `base`: E + (F − S)·k, unmixed.
 * Over an empty layer that lays the paint under the line; on a layer without
 * the line it is the paint itself; over an old fill it swaps the colour.
 */
export function saiPaintPixel(base: Uint8ClampedArray, bi: number, out: Uint8ClampedArray, oi: number, S: readonly number[], F: readonly number[], k: number): void {
  const j = oi * 4;
  const a = Math.min(255, Math.max(0, pm(base, bi, 3) + (F[3]! - S[3]!) * k));
  if (a <= 0) { out[j] = out[j + 1] = out[j + 2] = out[j + 3] = 0; return; }
  for (let c = 0; c < 3; c++) out[j + c] = Math.round((Math.min(255, Math.max(0, pm(base, bi, c) + (F[c]! - S[c]!) * k)) * 255) / a);
  out[j + 3] = Math.round(a);
}

/** Fills `layer` in place; the box written, or null when nothing was. */
export function saiFill(o: SaiFillInput): { x: number; y: number; w: number; h: number } | null {
  const zone = saiZone(o);
  if (!zone) return null;
  const { w, x0, y0, x1, y1, room, seed: S } = zone, bw = x1 - x0;
  const F = [o.color[0], o.color[1], o.color[2], 255];
  const base = o.layer.slice(y0 * w * 4, y1 * w * 4);
  let bx0 = w, by0 = zone.h, bx1 = -1, by1 = -1;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = y * w + x, r = room[(y - y0) * bw + x - x0]!;
    const weight = o.opacity * (o.clip ? o.clip[i]! / 255 : 1);
    const k = r * weight;
    if (k <= 0) continue;
    // `base` starts at row y0: the same pixel, read where it was.
    saiPaintPixel(base, i - y0 * w, o.layer, i, S, F, k);
    if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
  }
  return bx1 < 0 ? null : { x: bx0, y: by0, w: bx1 - bx0 + 1, h: by1 - by0 + 1 };
}
