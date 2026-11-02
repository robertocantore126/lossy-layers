// Saves the transient strips record-frames.mjs left in the page as PNG files.
//   node scripts/bench/save-strips.mjs <out-dir>
import { writeFileSync, mkdirSync } from 'node:fs';
const port = process.env.CDP_PORT ?? '9333', dir = process.argv[2] ?? '.';
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'window.__strips ?? []', returnByValue: true } }));
const strips = await new Promise((resolve) => { ws.onmessage = (e) => resolve(JSON.parse(e.data).result.result.value); });
mkdirSync(dir, { recursive: true });
strips.forEach((url, i) => writeFileSync(`${dir}/strip-${i}.png`, Buffer.from(url.split(',')[1], 'base64')));
console.log(`${strips.length} strips in ${dir}`);
ws.close();
