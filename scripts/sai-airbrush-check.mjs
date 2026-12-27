// The airbrush tip (SAI's soft button 0) along a straight stroke: what its
// middle builds up to against the density asked for, and its cross profile.
// Run: node --experimental-strip-types scripts/sai-airbrush-check.mjs
import { inkLinework } from '../src/core/sai/linework.ts';

let worst = 0;
for (const size of [6, 20, 60, 200]) {
  for (const density of [0.1, 0.3, 0.6, 1]) {
    const W = Math.ceil(size * 6 + 200), H = Math.ceil(size * 2 + 40), y = H / 2 + 0.3;
    const cov = inkLinework([{ x: 20, y, rounded: true }, { x: W - 20, y, rounded: true }], size, W, H, { button: 0, density });
    const at = (x, yy) => { const i = (Math.floor(yy) - cov.y0) * cov.w + (x - cov.x0); return (cov.c[i] ?? 0) / 32767; };
    const mid = at(W >> 1, y);
    const half = []; for (const f of [0.25, 0.5, 0.75, 1]) half.push(at(W >> 1, y + f * size / 2 * 1.5).toFixed(2));
    worst = Math.max(worst, Math.abs(mid - density));
    console.log(`size ${String(size).padStart(3)} density ${density.toFixed(1)}: middle ${mid.toFixed(3)}   across (¼…1 of the soft radius) ${half.join(' ')}`);
  }
}
console.log(`worst miss of the middle against the density: ${worst.toFixed(3)}`);
