import { registerBuiltinFilters } from './builtin';
import { getFilter } from './registry';
import type { ParamValues } from '../core/types';
declare function postMessage(message: unknown, transfer?: Transferable[]): void;
registerBuiltinFilters();
interface Job { id: number; filter: string; values: ParamValues; width: number; height: number; pixels?: Uint8ClampedArray<ArrayBuffer>; bitmap?: ImageBitmap; position?: [number, number, number, number] }
globalThis.onmessage = (event: MessageEvent<Job>) => {
  const job = event.data;
  try {
    const filter = getFilter(job.filter);
    if (!filter || !(filter.pure || (job.bitmap && filter.tilePure))) throw new Error('Filter is not a registered pure worker kernel');
    const source = new OffscreenCanvas(job.width, job.height);
    if (job.bitmap) { source.getContext('2d')!.drawImage(job.bitmap, 0, 0); job.bitmap.close(); }
    else source.getContext('2d')!.putImageData(new ImageData(job.pixels!, job.width, job.height), 0, 0);
    const canvas = source as unknown as HTMLCanvasElement;
    const result = job.position && filter.applyAt ? filter.applyAt(canvas, job.values, ...job.position) : filter.apply(canvas, job.values);
    if (job.bitmap) {
      const bitmap = (result as unknown as OffscreenCanvas).transferToImageBitmap();
      postMessage({ id: job.id, bitmap }, [bitmap]);
      return;
    }
    const pixels = result.getContext('2d')!.getImageData(0, 0, job.width, job.height).data;
    postMessage({ id: job.id, pixels }, [pixels.buffer]);
  } catch (error) { postMessage({ id: job.id, error: String(error) }); }
};
