import { crc32 } from '../../io/container';
declare function postMessage(message: unknown, transfer?: Transferable[]): void;
interface SyncFile { write(data: Uint8Array, options: { at: number }): number; read(data: Uint8Array, options: { at: number }): number; getSize(): number; flush(): void; close(): void }
let file: SyncFile | undefined, cursor = 0;
const free: { offset: number; length: number }[] = [];
const align = (n: number) => Math.ceil(n / 4096) * 4096;
async function initialize(): Promise<boolean> {
  if (file) return true;
  try {
    const root = await navigator.storage.getDirectory();
    if (!navigator.locks) return false;
    for await (const [name] of (root as FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (!name.startsWith('scratch-')) continue;
      await navigator.locks.request(`lossy-${name}`, { ifAvailable: true }, async lock => { if (lock) await root.removeEntry(name).catch(() => {}); });
    }
    const name = `scratch-${crypto.randomUUID()}`;
    await new Promise<void>((resolve, reject) => {
      void navigator.locks.request(`lossy-${name}`, async () => { resolve(); await new Promise(() => {}); }).catch(reject);
    });
    const handle = await root.getFileHandle(name, { create: true });
    file = await (handle as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncFile> }).createSyncAccessHandle();
    return true;
  } catch { return false; }
}
interface Job { id: number; op: 'init' | 'write' | 'read' | 'free'; bytes?: Uint8Array<ArrayBuffer>; offset?: number; length?: number; crc?: number }
let serial = Promise.resolve();
async function run(job: Job): Promise<void> {
  if (job.op === 'init') { postMessage({ id: job.id, available: await initialize() }); return; }
  if (!file) throw new Error('Scratch unavailable');
  if (job.op === 'write') {
    const bytes = job.bytes!, length = align(bytes.length);
    const index = free.findIndex(e => e.length >= length);
    const offset = index < 0 ? cursor : free[index]!.offset;
    if (index < 0) cursor += length;
    else { const e = free[index]!; e.offset += length; e.length -= length; if (!e.length) free.splice(index, 1); }
    if (file.write(bytes, { at: offset }) !== bytes.length) throw new Error('Short scratch write');
    file.flush();
    if (file.getSize() < offset + bytes.length) throw new Error('Scratch quota write was not persisted');
    const verify = new Uint8Array(bytes.length);
    if (file.read(verify, { at: offset }) !== bytes.length || crc32(verify) !== crc32(bytes)) throw new Error('Scratch write verification failed');
    postMessage({ id: job.id, offset, length: bytes.length, crc: crc32(bytes), size: file.getSize() });
  } else if (job.op === 'read') {
    const bytes = new Uint8Array(job.length!);
    if (file.read(bytes, { at: job.offset! }) !== bytes.length || crc32(bytes) !== job.crc) throw new Error('Scratch extent checksum mismatch');
    postMessage({ id: job.id, bytes }, [bytes.buffer]);
  } else {
    free.push({ offset: job.offset!, length: align(job.length!) }); free.sort((a, b) => a.offset - b.offset);
    for (let i = free.length - 2; i >= 0; i--) if (free[i]!.offset + free[i]!.length === free[i + 1]!.offset) { free[i]!.length += free[i + 1]!.length; free.splice(i + 1, 1); }
    postMessage({ id: job.id, size: file.getSize() });
  }
}
globalThis.onmessage = (event: MessageEvent<Job>) => {
  serial = serial.then(() => run(event.data)).catch(error => postMessage({ id: event.data.id, error: String(error) }));
};
