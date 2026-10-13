import WasmWorker from './wasm.worker?worker&inline';
import { WorkerPool } from '../core/workerPool';
import { ctx2d, newCanvas, resizeCanvas } from '../core/canvas';
import { flag } from '../core/flags';
import type { ParamValues } from '../core/types';
import type { Codec, PassContext } from './codecs';
interface Job { codec: string; px: Uint8ClampedArray<ArrayBuffer>; w: number; h: number; values: ParamValues; pass: PassContext }
export interface PixelResult { px: Uint8ClampedArray<ArrayBuffer>; bytes: number; encoded: ArrayBuffer; mime: string }
type Response = PixelResult & { id: number; error?: string };
let pool: WorkerPool<Job, Response> | undefined;
export function runPixels(codec: string, px: Uint8ClampedArray<ArrayBuffer>, w: number, h: number, values: ParamValues, pass: PassContext): Promise<PixelResult> {
  const transfer = px.buffer;
  return (pool ??= new WorkerPool(() => new WasmWorker())).run(() => [{ codec, px, w, h, values, pass: { index: pass.index, total: pass.total } }, [transfer]]);
}
const adapters = new WeakMap<Codec, Map<string, Codec>>();
export function codecForEncoder(codec: Codec, encoder?: string, mode = 'baseline'): Codec {
  if (!flag('wasmCodec') || encoder !== 'wasm' || !codec.runPixels) return codec;
  let modes=adapters.get(codec);if(!modes){modes=new Map();adapters.set(codec,modes);}
  let adapter = modes.get(mode);
  if (!adapter) {
    adapter = { ...codec, id: `${codec.id}-wasm-${mode}`, async run(source, values, pass) {
      const w = source.width, h = source.height;
      // Read the live composite synchronously before yielding or transferring.
      const px = ctx2d(source).getImageData(0, 0, w, h).data;
      const result = await codec.runPixels!(px, w, h, { ...values, wasmMode: values['wasmMode'] ?? mode }, pass);
      const canvas = pass.destination && pass.destination !== source ? pass.destination : newCanvas(w, h);
      resizeCanvas(canvas, w, h); ctx2d(canvas).putImageData(new ImageData(result.px, w, h), 0, 0);
      return { canvas, blob: new Blob([result.encoded], { type: result.mime }), reportedBytes: result.bytes };
    } };
    modes.set(mode, adapter);
  }
  return adapter;
}
