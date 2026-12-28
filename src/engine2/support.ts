import { flag } from '../core/flags';

export interface Engine2Support {
  supported: boolean;
  reason: string | null;
}

let cached: Engine2Support | null = null;

/**
 * Check whether the current browser session can run Engine 2:
 * requires `crossOriginIsolated`, `SharedArrayBuffer`, WebGPU, and shared
 * 64-bit WebAssembly Memory (`index: 'i64', shared: true`).
 */
export function checkEngine2Support(): Engine2Support {
  if (cached) return cached;
  if (typeof globalThis === 'undefined') {
    return (cached = { supported: false, reason: 'Engine 2 unavailable: non-browser environment.' });
  }
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    return (cached = {
      supported: false,
      reason: 'Engine 2 requires cross-origin isolation (COOP/COEP) for shared memory; using the current engine.',
    });
  }
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    return (cached = {
      supported: false,
      reason: 'Engine 2 requires WebGPU (Chrome/Edge); using the current engine.',
    });
  }
  try {
    // Probe shared 64-bit WebAssembly.Memory (Memory64, W3C `address: 'i64'`).
    const desc = { initial: 1n, maximum: 2n, shared: true, address: 'i64' };
    new WebAssembly.Memory(desc as unknown as WebAssembly.MemoryDescriptor);
  } catch {
    try {
      const legacy = { initial: 1n, maximum: 2n, shared: true, index: 'i64' };
      new WebAssembly.Memory(legacy as unknown as WebAssembly.MemoryDescriptor);
    } catch {
      return (cached = {
        supported: false,
        reason: 'Engine 2 requires 64-bit shared WebAssembly memory (Memory64); using the current engine.',
      });
    }
  }
  return (cached = { supported: true, reason: null });
}

/** True only when the `engine2` flag is enabled AND the browser supports all requirements. */
export function engine2Enabled(): boolean {
  return flag('engine2') && checkEngine2Support().supported;
}
