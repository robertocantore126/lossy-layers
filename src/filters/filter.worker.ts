import { registerBuiltinFilters } from './builtin';
import { getFilter } from './registry';
import type { ParamValues } from '../core/types';
declare function postMessage(message: unknown, transfer?: Transferable[]): void;
registerBuiltinFilters();
interface Job { id: number; filter: string; values: ParamValues; width: number; height: number; pixels: Uint8ClampedArray<ArrayBuffer> }
globalThis.onmessage = (event: MessageEvent<Job>) => {
  const job = event.data;
  try {
    const filter = getFilter(job.filter);
    if (!filter?.pure) throw new Error('Filter is not a registered pure worker kernel');
    const source = new OffscreenCanvas(job.width, job.height);
    source.getContext('2d')!.putImageData(new ImageData(job.pixels, job.width, job.height), 0, 0);
    const result = filter.apply(source as unknown as HTMLCanvasElement, job.values);
    const pixels = result.getContext('2d')!.getImageData(0, 0, job.width, job.height).data;
    postMessage({ id: job.id, pixels }, [pixels.buffer]);
  } catch (error) { postMessage({ id: job.id, error: String(error) }); }
};
