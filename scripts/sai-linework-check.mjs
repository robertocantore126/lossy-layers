// Compares src/core/sai/linework.ts with what PaintTool SAI rasterized itself:
// the strokes of linetest.sai's linework layer (E:/sai-re/linework1.json) against
// the alpha of its merged copy (E:/sai-re/layer5_alpha_1024.u8, 1024²).
// Run: node --experimental-strip-types scripts/sai-linework-check.mjs
import { readFileSync, existsSync } from 'node:fs';
import { inkLinework } from '../src/core/sai/linework.ts';

const JSON_PATH = process.env.SAI_LW_JSON ?? 'E:/sai-re/linework1.json';
const ALPHA_PATH = process.env.SAI_LW_ALPHA ?? 'E:/sai-re/layer5_alpha_1024.u8';
if (!existsSync(JSON_PATH) || !existsSync(ALPHA_PATH)) {
  console.log('reference files absent, skipped');
  process.exit(0);
}
const strokes = JSON.parse(readFileSync(JSON_PATH, 'utf8'));
const want = readFileSync(ALPHA_PATH);
const N = 1024;
const got = new Float64Array(N * N);
for (const st of strokes) {
  const cp = st.cps.map((c) => ({ x: c[0], y: c[1], rounded: !!c[2] }));
  const cov = inkLinework(cp, st.size, N, N);
  if (!cov) continue;
  for (let j = 0; j < cov.h; j++) for (let i = 0; i < cov.w; i++) {
    const a = cov.c[j * cov.w + i] / 32767;
    const k = (cov.y0 + j) * N + cov.x0 + i;
    got[k] = a + got[k] * (1 - a);
  }
}
let sq = 0, n = 0, big = 0;
for (let i = 0; i < N * N; i++) {
  const w = want[i] / 255, g = got[i];
  if (g > 0 || w > 0) { const e = (g - w) * 255; sq += e * e; n++; if (Math.abs(e) > 16) big++; }
}
const rms = Math.sqrt(sq / n);
console.log(`${strokes.length} strokes vs SAI: rms ${rms.toFixed(2)}/255 over ${n} px, ${big} off by more than 16`);
process.exit(rms < 4 && big < 60 ? 0 : 1);
