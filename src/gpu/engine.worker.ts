import { EngineRuntime } from './engineRuntime';
import type { EngineRequest, EngineReply } from './engineClient';

declare function postMessage(message: EngineReply, transfer?: Transferable[]): void;
const runtime = new EngineRuntime();
addEventListener('message', async (event: MessageEvent<EngineRequest>) => {
  const reply = await runtime.handle(event.data);
  postMessage(reply, reply.bitmap ? [reply.bitmap] : []);
});
