import initialize, { type JpegModule } from './native/jpeg-stream.js';
declare function postMessage(message: unknown, transfer?: Transferable[]): void;
let module: JpegModule, encoder = 0, rows = 0, width = 0, quality = 24;
let chain = Promise.resolve();
interface Job { id: number; op: 'begin' | 'band' | 'finish'; width?: number; height?: number; quality?: number; passes?: number; pixels?: Uint8Array<ArrayBuffer> }
async function run(job: Job): Promise<void> {
  module ??= await initialize();
  if (job.op === 'begin') {
    if (encoder) module._encoder_free(encoder);
    width = job.width!; quality = job.quality!; rows = 0;
    encoder = module._encoder_begin(width, job.height!, quality);
    if (!encoder) throw new Error('JPEG dimensions or allocation unsupported');
  } else if (job.op === 'band') {
    const pixels = job.pixels!, count = pixels.length / (width * 4);
    if (!Number.isInteger(count) || !encoder) throw new Error('Invalid scanline band');
    const pointer = module._malloc(pixels.length);
    try {
      if (!pointer) throw new Error('JPEG band allocation failed');
      module.HEAPU8.set(pixels, pointer);
      if (!module._encoder_write(encoder, pointer, count)) throw new Error('JPEG scanline write failed');
      rows += count;
    } finally { module._free(pointer); }
  } else {
    if (!encoder || !module._encoder_finish(encoder)) throw new Error('Incomplete JPEG scanlines');
    for (let i = 1; i < (job.passes ?? 1); i++) {
      const next = module._encoder_transcode(module._encoder_data(encoder), module._encoder_size(encoder), quality);
      if (!next) throw new Error('JPEG streaming generation failed');
      module._encoder_free(encoder); encoder = next;
    }
    const bytes = module.HEAPU8.slice(module._encoder_data(encoder), module._encoder_data(encoder) + module._encoder_size(encoder));
    module._encoder_free(encoder); encoder = 0;
    postMessage({ id: job.id, bytes, rows }, [bytes.buffer]); return;
  }
  postMessage({ id: job.id, rows });
}
globalThis.onmessage = (event: MessageEvent<Job>) => {
  chain = chain.then(() => run(event.data)).catch(error => {
    if (encoder) { module._encoder_free(encoder); encoder = 0; }
    postMessage({ id: event.data.id, error: String(error) });
  });
};
