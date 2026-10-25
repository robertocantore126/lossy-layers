/*
 * How close two selection masks are.
 *
 * Reported as a pair, always. IoU alone rewards a mask that is right
 * everywhere except the edge, and the edge is the whole of what object
 * selection is judged on: a selection that includes the right object with a
 * halo of background scores well on IoU and looks wrong. So the region score
 * and the boundary score are read together, and never averaged into one
 * number — a single figure would hide exactly the disagreement that matters.
 */

/** Coverage at or above this counts as selected, the same rule the tools use. */
export const SOLID = 128;

/**
 * Selected/not, one byte per pixel, from RGBA bytes.
 *
 * A mask arrives one of two ways and both are taken, because the two sources
 * disagree and neither is wrong: the tool draws white into a transparent
 * canvas, so its selection is the alpha channel, while Photoshop saves a
 * black-and-white picture with no transparency, so its selection is the
 * luminance. Reading alpha on a Photoshop mask would call every pixel selected
 * — the whole image is opaque — and the bench would score the empty answer at
 * IoU 1 with the reference and at 0 with the tool. So the image decides: any
 * transparency at all means alpha is the mask, a fully opaque image means
 * luminance is.
 */
export function coverage(rgba, n = rgba.length / 4) {
  let translucent = false;
  for (let i = 0; i < n && !translucent; i++) translucent = rgba[i * 4 + 3] < 255;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = (translucent
      ? rgba[i * 4 + 3]
      : 0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]) >= SOLID ? 1 : 0;
  }
  return out;
}

/** Intersection over union. Two empty masks agree completely. */
export function iou(a, b) {
  let both = 0;
  let either = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x && y) both++;
    if (x || y) either++;
  }
  return either ? both / either : 1;
}

/** Outline pixels: selected, with at least one neighbour that is not. */
export function boundary(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      const left = x === 0 || !mask[i - 1];
      const right = x === w - 1 || !mask[i + 1];
      const up = y === 0 || !mask[i - w];
      const down = y === h - 1 || !mask[i + w];
      if (left || right || up || down) out[i] = 1;
    }
  }
  return out;
}

/**
 * Distance, in pixels, from every pixel to the nearest `edge` pixel.
 *
 * A two-pass chamfer transform rather than a distance transform library: the
 * bench compares a handful of images, and a straight sweep is exact enough at
 * the one-pixel tolerance this is asked about.
 */
export function distance(edge, w, h) {
  const INF = 1e9;
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = edge[i] ? 0 : INF;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (d[i] === 0) continue;
      let m = d[i];
      if (x > 0) m = Math.min(m, d[i - 1] + 1);
      if (y > 0) m = Math.min(m, d[i - w] + 1);
      if (x > 0 && y > 0) m = Math.min(m, d[i - w - 1] + 1.4142);
      if (x < w - 1 && y > 0) m = Math.min(m, d[i - w + 1] + 1.4142);
      d[i] = m;
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (d[i] === 0) continue;
      let m = d[i];
      if (x < w - 1) m = Math.min(m, d[i + 1] + 1);
      if (y < h - 1) m = Math.min(m, d[i + w] + 1);
      if (x < w - 1 && y < h - 1) m = Math.min(m, d[i + w + 1] + 1.4142);
      if (x > 0 && y < h - 1) m = Math.min(m, d[i + w - 1] + 1.4142);
      d[i] = m;
    }
  }
  return d;
}

/**
 * Boundary F-score at `tolerance` pixels.
 *
 * `precision` is the share of `a`'s outline within reach of `b`'s — a mask
 * that grew a halo fails it. `recall` is the share of `b`'s outline within
 * reach of `a`'s — a mask that lost the object's fingers fails that. Both
 * matter and they fail in opposite directions, which is why neither is folded
 * away.
 */
export function boundaryF(a, b, w, h, tolerance = 2) {
  const ea = boundary(a, w, h);
  const eb = boundary(b, w, h);
  const db = distance(eb, w, h);
  const da = distance(ea, w, h);
  let na = 0;
  let pa = 0;
  let nb = 0;
  let pb = 0;
  for (let i = 0; i < w * h; i++) {
    if (ea[i]) { na++; if (db[i] <= tolerance) pa++; }
    if (eb[i]) { nb++; if (da[i] <= tolerance) pb++; }
  }
  const precision = na ? pa / na : 1;
  const recall = nb ? pb / nb : 1;
  const f = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { precision, recall, f };
}
