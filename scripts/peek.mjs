// Print the #result text of a running headless page (diagnostic only).
import { readFileSync } from 'node:fs';
const [portFile] = process.argv.slice(2);
const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = pages.find((p) => p.type === 'page');
console.log('URL ' + page.url);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
const text = await new Promise((resolve) => {
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id === 1) resolve(m.result?.result?.value ?? ''); });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: "document.querySelector('#result')?.textContent ?? ''", returnByValue: true } }));
});
console.log(String(text).slice(0, Number(process.argv[3] ?? 1200)));
ws.close();
