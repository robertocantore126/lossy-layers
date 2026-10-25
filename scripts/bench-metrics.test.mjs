// Self-test for the bench metrics: known answers, not impressions.
// Run with `node scripts/bench-metrics.test.mjs`.

import { boundaryF, coverage, iou } from './bench-metrics.mjs';

let failures = 0;
const near = (got, want, what, slack = 1e-6) => {
  const ok = Math.abs(got - want) <= slack;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}: ${got.toFixed(4)} (expected ${want.toFixed(4)})`);
};

const W = 40;
const H = 40;
const rect = (x0, y0, w, h) => {
  const m = new Uint8Array(W * H);
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) m[y * W + x] = 1;
  return m;
};

const a = rect(10, 10, 20, 10);
const b = rect(10, 10, 20, 10);
const shifted = rect(11, 10, 20, 10);
const half = rect(10, 10, 10, 10);
const empty = new Uint8Array(W * H);
const full = new Uint8Array(W * H).fill(1);

near(iou(a, b), 1, 'identical masks have IoU 1');
near(iou(a, shifted), (19 * 10) / (21 * 10), 'one-pixel shift: IoU is the overlap over the union');
near(iou(a, half), 100 / 200, 'half the area: IoU 0.5');
near(iou(empty, empty), 1, 'two empty masks agree');
near(iou(empty, full), 0, 'empty against everything disagrees');

// A one-pixel shift is a perfect boundary within two pixels of tolerance.
const shiftF = boundaryF(a, shifted, W, H, 2);
near(shiftF.f, 1, 'one-pixel shift keeps the boundary F at tolerance 2', 1e-3);

// A horizontal shift keeps the two long edges collinear, so only the end caps
// fall out of reach: 40 of the 56 outline pixels still land, and both sides of
// the comparison agree on that.
const slide = rect(14, 10, 20, 10);
const slideF = boundaryF(a, slide, W, H, 2);
near(slideF.f, 40 / 56, 'a horizontal shift keeps the shared edges, not the end caps', 1e-3);
near(slideF.precision, slideF.recall, 'and scores the same both ways round', 1e-3);

// Shifted diagonally, nothing lands — and the point of the pair is that IoU
// still calls this half right while the edge score calls it wrong.
const diagonal = rect(13, 13, 20, 10);
const diagonalF = boundaryF(a, diagonal, W, H, 2);
if (!(diagonalF.f < 0.25 && iou(a, diagonal) > 0.4)) failures++;
console.log(`${diagonalF.f < 0.25 && iou(a, diagonal) > 0.4 ? 'PASS' : 'FAIL'} a diagonal shift scores badly on the edge and well on the region: F ${diagonalF.f.toFixed(4)} IoU ${iou(a, diagonal).toFixed(4)}`);

// A mask that swallowed a box twice as tall keeps the top edge and loses the rest.
const tall = rect(10, 10, 20, 20);
const tallF = boundaryF(a, tall, W, H, 2);
const okTall = tallF.precision > 0 && tallF.precision < 1 && tallF.recall > 0 && tallF.recall < 1 && tallF.f < 1;
if (!okTall) failures++;
console.log(`${okTall ? 'PASS' : 'FAIL'} a grown mask scores partly, not wholly: ${tallF.f.toFixed(4)}`);

// Coverage is a threshold at half, matching the tools' SOLID.
const rgba = new Uint8ClampedArray([0, 0, 0, 127, 0, 0, 0, 128, 0, 0, 0, 0]);
const cov = coverage(rgba, 3);
const okCover = cov[0] === 0 && cov[1] === 1 && cov[2] === 0;
if (!okCover) failures++;
console.log(`${okCover ? 'PASS' : 'FAIL'} coverage splits at 128: ${Array.from(cov).join('')}`);

// A Photoshop mask is an opaque black-and-white picture: read on luminance, not
// alpha, or every pixel of it counts as selected.
const opaque = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255, 200, 200, 200, 255]);
const grey = coverage(opaque, 3);
const okGrey = grey[0] === 0 && grey[1] === 1 && grey[2] === 1;
if (!okGrey) failures++;
console.log(`${okGrey ? 'PASS' : 'FAIL'} an opaque mask is read on luminance: ${Array.from(grey).join('')}`);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
