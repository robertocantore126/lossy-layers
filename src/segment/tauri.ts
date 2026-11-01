import type { NativeEndpoint, NativeOp } from './types';

/**
 * The desktop app's side of the segmenter's native path, on the main thread.
 *
 * Reached through `__TAURI_INTERNALS__` rather than the `@tauri-apps/api`
 * package: the app ships as one HTML file for the browser too, and three calls
 * do not justify a dependency that is dead code there.
 */
interface Internals {
  invoke(cmd: string, args?: unknown): Promise<unknown>;
}

interface TauriGlobal {
  event?: { listen(name: string, fn: (e: { payload: unknown }) => void): Promise<() => void> };
}

const internals = (): Internals | null =>
  (globalThis as unknown as { __TAURI_INTERNALS__?: Internals }).__TAURI_INTERNALS__ ?? null;

/**
 * The tensor endpoint when the models can run natively: inside Tauri, with
 * ONNX Runtime found. Why they cannot is logged, not thrown: the browser path
 * is the answer then, and it works.
 */
export async function nativeEndpoint(): Promise<NativeEndpoint | null> {
  const t = internals();
  if (!t) return null;
  try {
    const e = (await t.invoke('ort_status')) as NativeEndpoint & { runtime: string };
    console.info(`[segment] native ONNX Runtime: ${e.runtime}`);
    return { url: e.url, token: e.token };
  } catch (e) {
    console.warn(`[segment] native ONNX Runtime unavailable, using WebGPU: ${String(e)}`);
    return null;
  }
}

/** Carry out a worker's request. */
export async function nativeOp(op: NativeOp): Promise<unknown> {
  const t = internals();
  if (!t) throw new Error('not running in the desktop app');
  switch (op.op) {
    case 'fetch':
      return t.invoke('ort_fetch', { dir: op.dir, name: op.name, url: op.url });
    case 'load':
      return t.invoke('ort_load', { dir: op.dir, key: op.key, main: op.main, fuse: op.fuse });
  }
}

/** Download progress of model files, as the app reports it. */
export function onNativeProgress(fn: (p: { dir: string; name: string; loaded: number; total: number }) => void): void {
  const g = (globalThis as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
  void g?.event?.listen('ort-progress', (e) => fn(e.payload as { dir: string; name: string; loaded: number; total: number }));
}
