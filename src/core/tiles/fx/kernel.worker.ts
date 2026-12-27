import { FxTiles } from './glue';
import type { AlphaBox } from '../alphaBox';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

export type KernelId =
  | 'lut3'
  | 'levels'
  | 'threshold'
  | 'hue_sat'
  | 'gradient_map'
  | 'flip_h'
  | 'flip_v'
  | 'shift'
  | 'fill'
  | 'erase'
  | 'blend_over'
  | 'box_blur'
  | 'gaussian'
  | 'motion_blur'
  | 'unsharp'
  | 'high_pass'
  | 'mask_combine'
  | 'mask_invert'
  | 'mask_threshold'
  | 'resample';

export const KERNEL_CODE: Record<KernelId, number> = {
  lut3: 0,
  levels: 1,
  threshold: 2,
  hue_sat: 3,
  gradient_map: 4,
  flip_h: 5,
  flip_v: 6,
  shift: 7,
  fill: 8,
  erase: 9,
  blend_over: 10,
  box_blur: 11,
  gaussian: 12,
  motion_blur: 13,
  unsharp: 14,
  high_pass: 15,
  mask_combine: 16,
  mask_invert: 17,
  mask_threshold: 18,
  resample: 19,
};

export interface KernelJob {
  kernel: KernelId;
  params: number[] | ArrayBuffer;
  input: ArrayBuffer;
  blockW: number;
  blockH: number;
  cropX: number;
  cropY: number;
  w: number;
  h: number;
  coverage?: ArrayBuffer;
  original?: ArrayBuffer;
  lockAlpha?: boolean;
}

export interface KernelResult {
  rgba?: ArrayBuffer;
  solid?: number;
  alphaBox: AlphaBox | null;
  m4: ArrayBuffer;
  m16: ArrayBuffer;
}

let api: FxTiles | null = null;
let srcPtr = 0, srcCap = 0;
let paramsPtr = 0, paramsCap = 0;
let covPtr = 0, origPtr = 0;
let dstPtr = 0, m4Ptr = 0, m16Ptr = 0, metaPtr = 0;

function ensureSrc(bytes: number): void {
  if (bytes <= srcCap) return;
  if (srcPtr) api!.free(srcPtr, srcCap);
  srcCap = Math.max(bytes, srcCap * 2, FxTiles.TILE_BYTES);
  srcPtr = api!.alloc(srcCap);
}

function ensureParams(bytes: number): void {
  if (bytes <= paramsCap) return;
  if (paramsPtr) api!.free(paramsPtr, paramsCap);
  paramsCap = Math.max(bytes, 1024);
  paramsPtr = api!.alloc(paramsCap);
}

globalThis.onmessage = (event: MessageEvent<{ id: number; url?: string; job?: KernelJob }>) => {
  const req = event.data;
  void (async () => {
    try {
      if (req.url) {
        api = await FxTiles.load(req.url, {
          readAt: () => -1, writeAt: () => -1, flush: () => 0, size: () => 0,
          nowMs: () => performance.now(), log: () => {},
        });
        srcCap = FxTiles.TILE_BYTES;
        srcPtr = api.alloc(srcCap);
        paramsCap = 1024;
        paramsPtr = api.alloc(paramsCap);
        covPtr = api.alloc(256 * 256);
        origPtr = api.alloc(FxTiles.TILE_BYTES);
        dstPtr = api.alloc(FxTiles.TILE_BYTES);
        m4Ptr = api.alloc(64 * 64 * 4);
        m16Ptr = api.alloc(16 * 16 * 4);
        metaPtr = api.alloc(6 * 4);
        postMessage({ id: req.id, ready: true });
        return;
      }
      const job = req.job;
      if (!api || !job) throw new Error('Invalid kernel job');
      const code = KERNEL_CODE[job.kernel];
      if (code === undefined) throw new Error(`Unknown kernel ${job.kernel}`);

      const srcBytes = new Uint8Array(job.input);
      ensureSrc(srcBytes.byteLength);
      api.view(srcPtr, srcBytes.byteLength).set(srcBytes);

      let pLen = 0;
      if (job.params instanceof ArrayBuffer) {
        const pb = new Uint8Array(job.params);
        pLen = pb.byteLength;
        ensureParams(pLen);
        api.view(paramsPtr, pLen).set(pb);
      } else if (job.params.length) {
        pLen = job.params.length * 4;
        ensureParams(pLen);
        new Float32Array(api.memory.buffer, paramsPtr, job.params.length).set(job.params);
      }

      let cPtr = 0;
      if (job.coverage) {
        const cb = new Uint8Array(job.coverage);
        api.view(covPtr, cb.byteLength).set(cb);
        cPtr = covPtr;
      }
      let oPtr = 0;
      if (job.original) {
        const ob = new Uint8Array(job.original);
        api.view(origPtr, ob.byteLength).set(ob);
        oPtr = origPtr;
      }

      const rc = api.kernel(
        code, srcPtr, job.blockW, job.blockH, job.cropX, job.cropY, job.w, job.h,
        pLen ? paramsPtr : 0, pLen, cPtr, oPtr, job.lockAlpha ? 1 : 0,
        dstPtr, m4Ptr, m16Ptr, metaPtr,
      );
      if (rc !== 0) throw new Error(`fx_kernel(${job.kernel}) failed with ${rc}`);

      const meta = new Int32Array(api.memory.buffer, metaPtr, 6);
      const solid = meta[0] === 1 ? (meta[1]! >>> 0) : undefined;
      const alphaBox: AlphaBox | null = meta[2]! >= 0 ? { x0: meta[2]!, y0: meta[3]!, x1: meta[4]!, y1: meta[5]! } : null;
      const mw = Math.ceil(job.w / 4), mh = Math.ceil(job.h / 4);
      const nw = Math.ceil(mw / 4), nh = Math.ceil(mh / 4);
      const m4 = api.view(m4Ptr, mw * mh * 4).slice().buffer;
      const m16 = api.view(m16Ptr, nw * nh * 4).slice().buffer;
      const transfer: Transferable[] = [m4, m16];
      let rgba: ArrayBuffer | undefined;
      if (solid === undefined) {
        rgba = api.view(dstPtr, FxTiles.TILE_BYTES).slice().buffer;
        transfer.push(rgba);
      }
      const result: KernelResult = { ...(rgba ? { rgba } : {}), ...(solid !== undefined ? { solid } : {}), alphaBox, m4, m16 };
      postMessage({ id: req.id, result }, transfer);
    } catch (error) {
      postMessage({ id: req.id, error: String((error as Error)?.stack ?? error) });
    }
  })();
};
