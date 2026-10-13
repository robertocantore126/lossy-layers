import ScratchWorker from './scratch.worker?worker&inline';
import { WorkerPool } from '../workerPool';
import { flag } from '../flags';
interface Job { op: 'init' | 'read' | 'write' | 'free'; bytes?: Uint8Array<ArrayBuffer>; offset?: number; length?: number; crc?: number }
interface Reply { id: number; error?: string; available?: boolean; bytes?: Uint8Array<ArrayBuffer>; offset?: number; length?: number; crc?: number; size?: number }
const pool = new WorkerPool<Job, Reply>(() => new ScratchWorker(), 1);
let initialization: Promise<boolean> | undefined, disabled = false, warned = false;
export let scratchBytes = 0;
export function scratchAvailable(): Promise<boolean> {
  if (disabled || !flag('scratchDisk')) return Promise.resolve(false);
  return probeScratch();
}
export function probeScratch(): Promise<boolean> {
  if (disabled) return Promise.resolve(false);
  return initialization ??= pool.run(() => [{ op: 'init' }, []]).then(r => !!r.available).catch(() => false);
}
export function warnScratch(error: unknown): void {
  disabled = true;
  if (!warned) { warned = true; globalThis.dispatchEvent(new CustomEvent('lossy-perf-warning', { detail: `Scratch unavailable; pixels remain in memory. ${String(error)}` })); }
}
export async function writeScratch(bytes: Uint8Array<ArrayBuffer>): Promise<{ file: 'scratch'; offset: number; length: number; crc: number } | null> {
  if (!await scratchAvailable()) return null;
  try {
    const copy = bytes.slice();
    const r = await pool.run(() => [{ op: 'write', bytes: copy }, [copy.buffer]]);
    scratchBytes = r.size!; return { file: 'scratch', offset: r.offset!, length: r.length!, crc: r.crc! };
  } catch (error) { warnScratch(error); return null; }
}
export async function readScratch(extent: { offset: number; length: number; crc?: number }): Promise<Uint8Array<ArrayBuffer>> {
  const r = await pool.run(() => [{ op: 'read', ...extent }, []]);
  if (!r.bytes) throw new Error('Scratch read returned no data'); return r.bytes;
}
export function freeScratch(extent: { offset: number; length: number }): void { void pool.run(() => [{ op: 'free', ...extent }, []]).catch(() => {}); }
