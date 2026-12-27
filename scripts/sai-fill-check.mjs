// Checks src/core/sai/fill.ts against SAI linework, without the app.
// A closed loop is inked with the SAI pen and filled from its middle, both on
// the layer that holds the line and on a layer of its own under it. The truth
// is "the line over the fill colour" for every pixel inside the stroke's
// centreline and "the line alone" outside it; pixels within 0.75 px of the
// centreline are where the two meet and are not judged.
// Run: node --experimental-strip-types scripts/sai-fill-check.mjs
import { inkLinework, tessellate } from '../src/core/sai/linework.ts';
import { saiFill } from '../src/core/sai/fill.ts';

const W = 200, H = 200, TOL = 4;
let failed = 0;
const check = (name, bad, total) => { const ok = bad === 0; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${bad}/${total} px off by more than ${TOL}`); if (!ok) failed++; };

function shape(size, rounded) {
  const cp = [];
  for (let k = 0; k < 8; k++) { const a = (k / 8) * Math.PI * 2; cp.push({ x: 100 + 60 * Math.cos(a) + 0.37, y: 100 + 45 * Math.sin(a) + 0.21, rounded }); }
  cp.push({ ...cp[0] });
  const cov = inkLinework(cp, size, W, H);
  const px = new Uint8ClampedArray(W * H * 4);
  for (let j = 0; j < cov.h; j++) for (let i = 0; i < cov.w; i++) px[((cov.y0 + j) * W + cov.x0 + i) * 4 + 3] = Math.round((cov.c[j * cov.w + i] * 255) / 32767);
  return { px, centre: tessellate(cp) };
}
function side(centre) {
  // +1 inside, -1 outside, 0 within 0.75 px of the centreline.
  const out = new Int8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const px = x + 0.5, py = y + 0.5;
    let inside = false, near = Infinity;
    for (let k = 0, j = centre.length - 1; k < centre.length; j = k++) {
      const a = centre[k], b = centre[j];
      if ((a.y > py) !== (b.y > py) && px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x) inside = !inside;
      const dx = b.x - a.x, dy = b.y - a.y, t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / (dx * dx + dy * dy || 1)));
      near = Math.min(near, Math.hypot(px - a.x - t * dx, py - a.y - t * dy));
    }
    out[y * W + x] = near < 0.75 ? 0 : inside ? 1 : -1;
  }
  return out;
}
function flood(ref, sx, sy, tol) {
  const inside = new Uint8Array(W * H), j0 = (sy * W + sx) * 4;
  const near = (i) => [0, 1, 2, 3].every((c) => Math.abs(ref[i * 4 + c] - ref[j0 + c]) <= tol);
  const st = [sy * W + sx];
  while (st.length) { const i = st.pop(); if (inside[i] || !near(i)) continue; inside[i] = 1; const x = i % W; if (x > 0) st.push(i - 1); if (x < W - 1) st.push(i + 1); if (i >= W) st.push(i - W); if (i + W < W * H) st.push(i + W); }
  return inside;
}
/** Layers bottom first, over white, straight 8-bit RGB. */
const composite = (layers, i) => { let rgb = [255, 255, 255]; for (const l of layers) { const a = l[i + 3] / 255; rgb = rgb.map((u, c) => l[i + c] * a + u * (1 - a)); } return rgb; };
const solid = (rgb) => { const p = new Uint8ClampedArray(W * H * 4); for (let i = 0; i < W * H; i++) p.set([...rgb, 255], i * 4); return p; };
function judge(name, got, lines, sides, fill) {
  const under = solid(fill);
  let bad = 0, total = 0;
  for (let i = 0; i < W * H; i++) {
    if (!sides[i]) continue;
    total++;
    const want = composite(sides[i] > 0 ? [under, lines] : [lines], i * 4), have = got(i * 4);
    if (want.some((v, c) => Math.abs(v - have[c]) > TOL)) { bad++; if (process.env.SHOW && bad <= 6) console.log("   ", i % W, Math.floor(i / W), sides[i], "line a", lines[i * 4 + 3], "want", want.map(Math.round), "have", have.map(Math.round)); }
  }
  check(name, bad, total);
}

for (const rounded of [true, false]) for (const size of [1, 3, 8, 20]) {
  const tag = `${rounded ? 'Curve' : 'Line'} ${size}px`;
  const { px: lines, centre } = shape(size, rounded), sides = side(centre);
  const inside = flood(lines, 100, 100, 23);

  const same = lines.slice();
  saiFill({ ref: lines, layer: same, w: W, h: H, seedX: 100, seedY: 100, inside, color: [255, 0, 0], opacity: 1 });
  judge(`${tag}, fill on the line layer`, (i) => composite([same], i), lines, sides, [255, 0, 0]);

  const own = new Uint8ClampedArray(W * H * 4);
  saiFill({ ref: lines, layer: own, w: W, h: H, seedX: 100, seedY: 100, inside, color: [255, 0, 0], opacity: 1 });
  judge(`${tag}, fill on its own layer under it`, (i) => composite([own, lines], i), lines, sides, [255, 0, 0]);

  const again = same.slice();
  saiFill({ ref: same, layer: again, w: W, h: H, seedX: 100, seedY: 100, inside: flood(same, 100, 100, 23), color: [0, 0, 255], opacity: 1 });
  judge(`${tag}, refilled blue on the line layer`, (i) => composite([again], i), lines, sides, [0, 0, 255]);
}
process.exit(failed ? 1 : 0);
