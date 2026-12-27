import { CoverageMap } from './brush-coverage';
import { tipTable } from './brush-tip';

/**
 * The brush worker (flag `dabKernel`): lays the dabs of one stroke into a
 * coverage map of its own and answers each batch with the 64-pixel cells it
 * changed. It is the main thread's own code, so the coverage is the same
 * float for float.
 */
type Msg =
  | { op: 'begin'; strokeId: number; width: number; height: number; hardness: number }
  /** `[x, y, radius, angle, roundness, flow, ceiling]` per dab. */
  | { op: 'dabs'; strokeId: number; dabs: Float64Array }
  | { op: 'end'; strokeId: number };

const post = (globalThis as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void }).postMessage.bind(globalThis);
const CELL = 64;
let stroke: { id: number; map: CoverageMap; hardness: number } | null = null;

globalThis.onmessage = (event: MessageEvent<Msg>) => {
  const msg = event.data;
  try {
    if (msg.op === 'begin') {
      stroke = { id: msg.strokeId, map: new CoverageMap(msg.width, msg.height, false), hardness: msg.hardness };
      return;
    }
    if (!stroke || stroke.id !== msg.strokeId) return;
    if (msg.op === 'end') { stroke = null; return; }
    const { map, hardness } = stroke, touched = new Set<number>(), a = msg.dabs;
    for (let i = 0; i + 6 < a.length; i += 7) {
      const radius = a[i + 2]!;
      map.stamp(
        { x: a[i]!, y: a[i + 1]!, radius, angle: a[i + 3]!, roundness: a[i + 4]!, flow: a[i + 5]!, ceiling: a[i + 6]! },
        tipTable(radius, hardness, 'round', false), 'buildup',
      );
      const r = map.takeDirty();
      if (!r) continue;
      for (let ty = Math.floor(r.y / CELL); ty * CELL < r.y + r.h; ty++)
        for (let tx = Math.floor(r.x / CELL); tx * CELL < r.x + r.w; tx++) touched.add(ty * 65536 + tx);
    }
    const cells: { tx: number; ty: number; cov: Float32Array }[] = [];
    for (const key of touched) {
      const tx = key % 65536, ty = Math.floor(key / 65536), cov = map.copyCell(tx, ty);
      if (cov) cells.push({ tx, ty, cov });
    }
    post({ op: 'cells', strokeId: msg.strokeId, cells }, cells.map((c) => c.cov.buffer));
  } catch (error) { post({ op: 'error', error: String(error) }); }
};
post({ op: 'ready' });
