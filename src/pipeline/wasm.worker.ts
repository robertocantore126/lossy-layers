import encodeJpeg, { init as initJpegEncoder } from '@jsquash/jpeg/encode';
import decodeJpeg, { init as initJpegDecoder } from '@jsquash/jpeg/decode';
import encodeWebp, { init as initWebpEncoder } from '@jsquash/webp/encode';
import decodeWebp, { init as initWebpDecoder } from '@jsquash/webp/decode';
import jpegEnc from '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm?url&inline';
import jpegDec from '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm?url&inline';
import webpEnc from '@jsquash/webp/codec/enc/webp_enc.wasm?url&inline';
import webpSimd from '@jsquash/webp/codec/enc/webp_enc_simd.wasm?url&inline';
import webpDec from '@jsquash/webp/codec/dec/webp_dec.wasm?url&inline';
import { simd } from 'wasm-feature-detect';
import type { ParamValues } from '../core/types';
import type { PassContext } from './codecs';
declare function postMessage(message: unknown, transfer?: Transferable[]): void;
const bytes = (url: string): Uint8Array => Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), c => c.charCodeAt(0));
const diagnostics: string[] = [];
const printErr = (text: string) => diagnostics.push(text);
let jpegReady: Promise<unknown> | undefined, webpReady: Promise<unknown> | undefined;
interface Job { id: number; codec: string; px: Uint8ClampedArray<ArrayBuffer>; w: number; h: number; values: ParamValues; pass: PassContext }
async function run(job: Job): Promise<void> {
  const { id, values: v, pass } = job;
  let codec = job.codec;
  const number = (name: string, fallback: number) => typeof v[name] === 'number' ? v[name] as number : fallback;
  let quality = number('quality', codec === 'webp' ? 20 : 24), px = job.px;
  if (codec === 'repost') {
    codec = (pass.index % 2 === 0) === (v['start'] !== 'webp') ? 'jpeg' : 'webp';
    quality = Math.max(1, number(codec === 'jpeg' ? 'jpegQuality' : 'webpQuality', 40) - number('decay', 3) * pass.index);
    const shrink = number('resample', 0) / 100;
    if (shrink > 0) {
      const full = new OffscreenCanvas(job.w, job.h), c = full.getContext('2d')!;
      c.putImageData(new ImageData(px, job.w, job.h), 0, 0);
      const small = new OffscreenCanvas(Math.max(1, Math.round(job.w * (1 - shrink))), Math.max(1, Math.round(job.h * (1 - shrink))));
      const s = small.getContext('2d')!; s.imageSmoothingQuality = 'high'; s.drawImage(full, 0, 0, small.width, small.height);
      c.imageSmoothingQuality = 'high'; c.drawImage(small, 0, 0, job.w, job.h); px = c.getImageData(0, 0, job.w, job.h).data;
    }
  }
  // PERF-TODO: the jsquash binding has no no-trellis switch; trellis_loops=0 emits an empty JPEG. Add a native binding before offering that control.
  let encoded: ArrayBuffer, decoded: ImageData;
  if (codec === 'jpeg') {
    await (jpegReady ??= Promise.all([initJpegEncoder({ printErr, wasmBinary: bytes(jpegEnc) }), initJpegDecoder({ printErr, wasmBinary: bytes(jpegDec) })]));
    encoded = await encodeJpeg(new ImageData(px, job.w, job.h), { quality, baseline: true, progressive: false, quant_table: 0, trellis_multipass: false, trellis_opt_zero: false, trellis_opt_table: false, trellis_loops: 1, auto_subsample: false, chroma_subsample: 2 });
    decoded = await decodeJpeg(encoded);
  } else if (codec === 'webp') {
    await (webpReady ??= (async () => {
      await Promise.all([initWebpEncoder({ printErr, wasmBinary: bytes(await simd() ? webpSimd : webpEnc) }), initWebpDecoder({ printErr, wasmBinary: bytes(webpDec) })]);
    })());
    encoded = await encodeWebp(new ImageData(px, job.w, job.h), { quality }); decoded = await decodeWebp(encoded);
  } else throw new Error(`No WASM encoder: ${codec}`);
  const returned = new Uint8ClampedArray(decoded.data);
  postMessage({ id, px: returned, encoded, bytes: encoded.byteLength, mime: codec === 'jpeg' ? 'image/jpeg' : 'image/webp' }, [returned.buffer, encoded]);
}
globalThis.onmessage = (event: MessageEvent<Job>) => { void run(event.data).catch(error => postMessage({ id: event.data.id, error: diagnostics.join(' | ') + ' ' + (error instanceof Error ? error.stack ?? error.message : JSON.stringify(error, Object.getOwnPropertyNames(Object(error)))) })); };


