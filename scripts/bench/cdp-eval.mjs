// Evaluates one expression in the desktop page over CDP and prints the value.
//   node scripts/bench/cdp-eval.mjs "<expression>"
const port = process.env.CDP_PORT ?? '9333';
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: process.argv[2], awaitPromise: true, returnByValue: true } }));
const reply = await new Promise((resolve) => { ws.onmessage = (e) => resolve(JSON.parse(e.data)); });
const r = reply.result;
console.log(r?.exceptionDetails ? 'ERROR ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text) : JSON.stringify(r?.result?.value, null, 1));
ws.close();
