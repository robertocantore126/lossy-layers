import { FxTiles } from './tiles/fx/glue';

declare function postMessage(message: unknown, transfer?: Transferable[]): void;

/**
 * Dedicated brush dab worker (Part 8.4 `dabKernel`).
 *
 * Receives small Float32Arrays of dabs `[cx, cy, radius, hardness, flow, mode]`
 * (6 floats per dab) from the main thread, accumulates them into 64×64 coverage
 * cells in Rust SIMD (`fx_dab_disc`), and posts changed 64×64 cells directly
 * over a MessagePort to the store/engine worker (or back to the caller).
 */

interface InitMsg {
  op: 'init';
  wasmUrl: string;
  port?: MessagePort;
}
interface DabMsg {
  op: 'dabs';
  strokeId: number;
  /** Packed `[cx, cy, radius, hardness, flow, mode]` tuples (6 floats each). */
  dabs: ArrayBuffer;
  /** Optional visible document bounds `[x0, y0, x1, y1]` for large-brush deferral (>= 256 px). */
  view?: [number, number, number, number];
}
interface FinishMsg {
  op: 'finish';
  strokeId: number;
}
interface ResetMsg {
  op: 'reset';
}

type Msg = InitMsg | DabMsg | FinishMsg | ResetMsg;

let api: FxTiles | null = null;
let cellPtr = 0;
let outPort: MessagePort | null = null;
const cells = new Map<string, { tx: number; ty: number; cov: Float32Array }>();
const deferredDabs = new Map<string, number[]>();
const LARGE_BRUSH_RADIUS = 128; // diameter >= 256 px
const MAX_DEFERRED_DABS = 2048;

function applyDabToCell(tx: number, ty: number, cx: number, cy: number, r: number, hard: number, flow: number, mode: number): boolean {
  const key = `${tx},${ty}`;
  let entry = cells.get(key);
  if (!entry) {
    entry = { tx, ty, cov: new Float32Array(4096) };
    cells.set(key, entry);
  }
  const f32 = new Float32Array(api!.memory.buffer, cellPtr, 4096);
  f32.set(entry.cov);
  const touched = api!.dabDisc(cellPtr, tx * 64, ty * 64, cx, cy, r, hard, flow, mode);
  if (touched > 0) {
    entry.cov.set(new Float32Array(api!.memory.buffer, cellPtr, 4096));
    return true;
  }
  return false;
}

function sendCells(strokeId: number, dirtyKeys: Set<string>, done = false): void {
  if (!dirtyKeys.size && !done) return;
  const payload: { tx: number; ty: number; cov: ArrayBuffer }[] = [];
  const transfer: Transferable[] = [];
  for (const k of dirtyKeys) {
    const e = cells.get(k);
    if (!e) continue;
    const copy = e.cov.slice().buffer;
    payload.push({ tx: e.tx, ty: e.ty, cov: copy });
    transfer.push(copy);
  }
  const target = outPort ?? (globalThis as unknown as { postMessage: typeof postMessage });
  target.postMessage({ op: 'coverageCells', strokeId, cells: payload, done }, transfer);
}

globalThis.onmessage = (event: MessageEvent<Msg>) => {
  const msg = event.data;
  void (async () => {
    try {
      if (msg.op === 'init') {
        api = await FxTiles.load(msg.wasmUrl, {
          readAt: () => -1, writeAt: () => -1, flush: () => 0, size: () => 0,
          nowMs: () => performance.now(), log: () => {},
        });
        cellPtr = api.alloc(4096 * 4);
        outPort = msg.port ?? null;
        postMessage({ op: 'ready' });
        return;
      }
      if (msg.op === 'reset') {
        cells.clear();
        deferredDabs.clear();
        return;
      }
      if (!api) return;
      if (msg.op === 'dabs') {
        const arr = new Float32Array(msg.dabs);
        const dirty = new Set<string>();
        const view = msg.view;
        for (let i = 0; i + 5 < arr.length; i += 6) {
          const cx = arr[i]!, cy = arr[i + 1]!, r = arr[i + 2]!, hard = arr[i + 3]!, flow = arr[i + 4]!, mode = arr[i + 5]!;
          const tx0 = Math.floor((cx - r - 1) / 64), ty0 = Math.floor((cy - r - 1) / 64);
          const tx1 = Math.floor((cx + r + 1) / 64), ty1 = Math.floor((cy + r + 1) / 64);
          const large = r >= LARGE_BRUSH_RADIUS && !!view;
          for (let ty = ty0; ty <= ty1; ty++) {
            for (let tx = tx0; tx <= tx1; tx++) {
              const key = `${tx},${ty}`;
              const visible = !large || (
                (tx + 1) * 64 >= view![0] && tx * 64 <= view![2] &&
                (ty + 1) * 64 >= view![1] && ty * 64 <= view![3]
              );
              if (!visible) {
                let list = deferredDabs.get(key);
                if (!list) deferredDabs.set(key, list = []);
                list.push(cx, cy, r, hard, flow, mode);
                // Flush immediately if a deferred tile accumulates > 2048 dabs (Part 8.4 point 5).
                if (list.length >= MAX_DEFERRED_DABS * 6) {
                  deferredDabs.delete(key);
                  for (let j = 0; j < list.length; j += 6) {
                    if (applyDabToCell(tx, ty, list[j]!, list[j + 1]!, list[j + 2]!, list[j + 3]!, list[j + 4]!, list[j + 5]!)) dirty.add(key);
                  }
                }
                continue;
              }
              if (applyDabToCell(tx, ty, cx, cy, r, hard, flow, mode)) dirty.add(key);
            }
          }
        }
        sendCells(msg.strokeId, dirty, false);
        return;
      }
      if (msg.op === 'finish') {
        const dirty = new Set<string>();
        for (const [key, list] of deferredDabs) {
          const [txs, tys] = key.split(',');
          const tx = Number(txs), ty = Number(tys);
          for (let j = 0; j < list.length; j += 6) {
            if (applyDabToCell(tx, ty, list[j]!, list[j + 1]!, list[j + 2]!, list[j + 3]!, list[j + 4]!, list[j + 5]!)) dirty.add(key);
          }
        }
        deferredDabs.clear();
        sendCells(msg.strokeId, dirty, true);
      }
    } catch (error) {
      postMessage({ op: 'error', error: String(error) });
    }
  })();
};
