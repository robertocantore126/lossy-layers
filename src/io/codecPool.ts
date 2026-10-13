import CodecWorker from './codec.worker?worker&inline';
import { WorkerPool } from '../core/workerPool';
import type { CodecRequest, CodecResponse } from './codecTypes';
type Body = CodecRequest extends infer R ? R extends { id: number } ? Omit<R, 'id'> : never : never;
/** Project codec facade over the shared transfer-only worker pool. */
export class CodecPool extends WorkerPool<Body, CodecResponse> {
  constructor(size?: number) { super(() => new CodecWorker(), size); }
}
