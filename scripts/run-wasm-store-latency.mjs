// Each case gets a fresh browser/worker; never run cases concurrently.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const base = process.argv[2] ?? 'http://localhost:5175';
const output = process.argv[3] ?? 'docs/wasm-store-latency-results.json';
const results = [];
for (const mem of [32, 256]) for (const brush of ['soft', 'wide']) for (const endpoint of ['compare', 'canvas']) {
  const page = `wasm-store-latency.html?perf=${mem === 32 ? 'latencyLow' : 'latencyNormal'}&brush=${brush}&endpoint=${endpoint}`;
  const args = ['scripts/run-page.mjs', base, page];
  const result = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', windowsHide: true }));
  results.push({ command: `node scripts/run-page.mjs ${base} "${page}"`, ...result });
  writeFileSync(output, JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify({ mem, brush, endpoint, summary: result.summary }));
}
console.log(`Raw samples and commands: ${output}`);
