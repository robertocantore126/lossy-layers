// Checks that LineworkStroke, read after every point as the SAI Pen does,
// ends with the same pixels as inkLinework over the same points.
// Run: node --experimental-strip-types scripts/sai-pen-check.mjs
import { inkLinework, LineworkStroke } from '../src/core/sai/linework.ts';

const W = 1080, H = 1080;
let failed = 0;
const sample = (cov, x, y) => (x >= cov.x0 && y >= cov.y0 && x < cov.x0 + cov.w && y < cov.y0 + cov.h ? cov.c[(y - cov.y0) * cov.w + x - cov.x0] : 0);
for (const size of [1, 3, 8, 20, 60]) {
  for (const [name, n, path] of [
    ['wave', 400, (t) => [100 + 800 * t, 150 + 80 * Math.sin(t * 25) + 700 * t]],
    ['loop', 300, (t) => [540 + 300 * Math.cos(t * 7) - 200 * t, 540 + 250 * Math.sin(t * 7)]],
    ['edge', 200, (t) => [-30 + 1140 * t, 5 + 20 * Math.sin(t * 30)]],
    ['dot', 1, () => [300.3, 300.7]],
  ]) {
    const cp = [];
    const stroke = new LineworkStroke(size, W, H);
    let got = null;
    for (let k = 0; k < n; k++) { const [x, y] = path(n > 1 ? k / (n - 1) : 0); cp.push({ x, y, rounded: true }); stroke.push(cp[k]); got = stroke.coverage(); }
    const want = inkLinework(cp, size, W, H);
    let bad = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (sample(got, x, y) !== sample(want, x, y)) bad++;
    console.log(`${bad ? 'FAIL' : 'ok  '} ${name} ${size}px: ${bad} px differ`);
    if (bad) failed++;
  }
}
process.exit(failed ? 1 : 0);
