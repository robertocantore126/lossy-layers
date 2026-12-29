import { flag } from '../core/flags';

/** Account owned textures, including effect temporaries. Swapchain images are
 * browser-owned and excluded. Counters survive document clear, not the device. */
const devices = new WeakMap<GPUDevice, { bytes: number; peakBytes: number; created: number; destroyed: number }>();
const textures = new WeakMap<GPUTexture, { device: GPUDevice; bytes: number }>();
interface GpuMemoryBudget {
  limitBytes: number;
  reclaim: (needBytes: number) => number;
  reclaiming: boolean;
}
const budgets = new WeakMap<GPUDevice, GpuMemoryBudget>();

export function setGpuMemoryLimit(device: GPUDevice, limitBytes: number, reclaim: (needBytes: number) => number): void {
  const existing = budgets.get(device);
  if (existing) {
    existing.limitBytes = Math.max(16 * 1048576, limitBytes);
    existing.reclaim = reclaim;
  } else {
    budgets.set(device, { limitBytes: Math.max(16 * 1048576, limitBytes), reclaim, reclaiming: false });
  }
}

export function clearGpuMemoryLimit(device: GPUDevice | null): void {
  if (device) budgets.delete(device);
}

export function gpuMemoryLimit(device: GPUDevice | null): number {
  return (device && budgets.get(device)?.limitBytes) || 0;
}

export function gpuLiveBytes(device: GPUDevice | null): number {
  return (device && devices.get(device)?.bytes) || 0;
}

function bytesPerPixel(format: GPUTextureFormat): number {
  if (format === 'rgba32float') return 16;
  if (format === 'rgba16float' || format === 'rg32float') return 8;
  if (format === 'r16float') return 2;
  if (format === 'r8unorm') return 1;
  return 4;
}
export function textureStats(device: GPUDevice) { return { ...(devices.get(device) ?? { bytes: 0, peakBytes: 0, created: 0, destroyed: 0 }) }; }
export function createTexture(device: GPUDevice, descriptor: GPUTextureDescriptor): GPUTexture {
  const bpp = bytesPerPixel(descriptor.format);
  const sz = descriptor.size;
  const w = Array.isArray(sz) ? sz[0] : (sz as GPUExtent3DDictStrict).width;
  const h = Array.isArray(sz) ? (sz[1] ?? 1) : ((sz as GPUExtent3DDictStrict).height ?? 1);
  const d = Array.isArray(sz) ? (sz[2] ?? 1) : ((sz as GPUExtent3DDictStrict).depthOrArrayLayers ?? 1);
  const estBytes = w * h * d * bpp;
  let stats = devices.get(device); if (!stats) devices.set(device, stats = { bytes: 0, peakBytes: 0, created: 0, destroyed: 0 });
  const budget = flag('gpuUnifiedBudget') ? budgets.get(device) : undefined;
  if (budget && !budget.reclaiming && stats.bytes + estBytes > budget.limitBytes) {
    budget.reclaiming = true;
    try {
      let over = stats.bytes + estBytes - budget.limitBytes;
      over -= trimTexturePool(device, over);
      if (over > 0) budget.reclaim(over);
    } finally {
      budget.reclaiming = false;
    }
  }
  const texture = device.createTexture(descriptor);
  const bytes = texture.width * texture.height * texture.depthOrArrayLayers * bpp;
  stats.bytes += bytes; stats.peakBytes = Math.max(stats.peakBytes, stats.bytes); stats.created++; textures.set(texture, { device, bytes }); return texture;
}
export function destroyTexture(texture: GPUTexture | null): void {
  if (!texture) return; const entry = textures.get(texture); if (!entry) return;
  const stats = devices.get(entry.device)!; stats.bytes -= entry.bytes; stats.destroyed++; textures.delete(texture); texture.destroy();
}

/**
 * Shared GPU texture pool for short-lived effect/compute intermediates (2.3).
 * Keyed by dimensions, format, and usage so stylePlanes/gaussianAlpha/distance
 * reuse textures across layers and frames instead of creating/destroying
 * hundreds of thousands of textures.
 */
interface PooledBucket { textures: GPUTexture[]; bytesEach: number }
interface DevicePool { buckets: Map<string, PooledBucket>; bytes: number; empty1x1?: GPUTexture }
const pools = new WeakMap<GPUDevice, DevicePool>();
const EFFECT_POOL_BUDGET = 128 * 1048576;

function poolOf(device: GPUDevice): DevicePool {
  let p = pools.get(device);
  if (!p) pools.set(device, p = { buckets: new Map(), bytes: 0 });
  return p;
}

export function acquirePooledTexture(device: GPUDevice, width: number, height: number, format: GPUTextureFormat, usage: GPUTextureUsageFlags): GPUTexture {
  const pool = poolOf(device);
  const key = `${width}x${height}:${format}:${usage}`;
  const bucket = pool.buckets.get(key);
  if (bucket && bucket.textures.length > 0) {
    const tex = bucket.textures.pop()!;
    pool.bytes -= bucket.bytesEach;
    if (bucket.textures.length === 0) pool.buckets.delete(key);
    return tex;
  }
  return createTexture(device, { size: [width, height], format, usage });
}

export function effectPoolBytes(device: GPUDevice | null): number {
  return (device && pools.get(device)?.bytes) || 0;
}

export function trimTexturePool(device: GPUDevice | null, needBytes: number): number {
  if (!device || needBytes <= 0) return 0;
  const pool = pools.get(device);
  if (!pool || pool.bytes <= 0) return 0;
  let freed = 0;
  while (freed < needBytes && pool.buckets.size > 0) {
    const firstKey = pool.buckets.keys().next().value!;
    const firstBucket = pool.buckets.get(firstKey)!;
    const victim = firstBucket.textures.shift()!;
    pool.bytes -= firstBucket.bytesEach;
    freed += firstBucket.bytesEach;
    if (firstBucket.textures.length === 0) pool.buckets.delete(firstKey);
    destroyTexture(victim);
  }
  return freed;
}

export function releasePooledTexture(device: GPUDevice, texture: GPUTexture | null): void {
  if (!texture) return;
  const entry = textures.get(texture);
  if (!entry || entry.device !== device) { destroyTexture(texture); return; }
  const pool = poolOf(device);
  const bytes = entry.bytes;
  const budget = flag('gpuUnifiedBudget') ? budgets.get(device) : undefined;
  const poolCap = budget ? Math.min(EFFECT_POOL_BUDGET, Math.floor(budget.limitBytes * 0.15)) : EFFECT_POOL_BUDGET;
  const live = devices.get(device)?.bytes ?? 0;
  // Near the limit a small pool still turns: with none, every effect made and destroyed its own pictures.
  const room = budget && live > budget.limitBytes * 0.85 ? poolCap / 4 : poolCap;
  if (bytes > room / 2) { destroyTexture(texture); return; }
  // Evict oldest buckets if over budget
  while (pool.bytes + bytes > room && pool.buckets.size > 0) {
    const firstKey = pool.buckets.keys().next().value!;
    const firstBucket = pool.buckets.get(firstKey)!;
    const victim = firstBucket.textures.shift()!;
    pool.bytes -= firstBucket.bytesEach;
    if (firstBucket.textures.length === 0) pool.buckets.delete(firstKey);
    destroyTexture(victim);
  }
  const key = `${texture.width}x${texture.height}:${texture.format}:${texture.usage}`;
  let bucket = pool.buckets.get(key);
  if (!bucket) pool.buckets.set(key, bucket = { textures: [], bytesEach: bytes });
  bucket.textures.push(texture);
  pool.bytes += bytes;
}

/** Shared 1x1 transparent placeholder texture per device, never destroyed per layer. */
export function emptyTexture1x1(device: GPUDevice): GPUTexture {
  const pool = poolOf(device);
  if (!pool.empty1x1) {
    pool.empty1x1 = createTexture(device, { size: [1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING });
  }
  return pool.empty1x1;
}

export function clearTexturePool(device: GPUDevice | null): void {
  if (!device) return;
  const pool = pools.get(device);
  if (!pool) return;
  for (const bucket of pool.buckets.values()) {
    for (const t of bucket.textures) destroyTexture(t);
  }
  pool.buckets.clear();
  pool.bytes = 0;
  if (pool.empty1x1) { destroyTexture(pool.empty1x1); pool.empty1x1 = undefined; }
}
