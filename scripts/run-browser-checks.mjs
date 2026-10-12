// Start `npm run dev -- --host 127.0.0.1 --port 5173` first.
// Usage: node scripts/run-browser-checks.mjs viewport-regression transform-regression
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const browser = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync);
if (!browser) throw new Error('Set CHROME_PATH to a Chromium browser executable.');
const tests = process.argv.slice(2);
if (!tests.length) throw new Error('Pass one or more regression page names.');
for (const test of tests) {
  if (!/^[a-z0-9-]+$/.test(test)) throw new Error('Invalid test name');
  const profile = mkdtempSync(join(tmpdir(), 'lossy-browser-check-'));
  const r = spawnSync(browser, ['--headless', '--disable-gpu', '--no-first-run', '--window-size=1440,1000',
    `--user-data-dir=${profile}`, '--dump-dom', '--virtual-time-budget=15000',
    `http://127.0.0.1:5173/scripts/${test}.html`], { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 20_000_000 });
  const result = r.stdout?.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  console.log(`${test}:\n${result ?? r.error?.message ?? r.stderr?.slice(-1000) ?? 'No result'}`);
  if (!result?.includes('PASS') || /FAIL|RUNNING/.test(result) || r.status !== 0) process.exitCode = 1;
}
