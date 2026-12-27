/** Account owned textures, including effect temporaries. Swapchain images are
 * browser-owned and excluded. Counters survive document clear, not the device. */
const devices = new WeakMap<GPUDevice, { bytes: number; peakBytes: number; created: number; destroyed: number }>();
const textures = new WeakMap<GPUTexture, { device: GPUDevice; bytes: number }>();
function bytesPerPixel(format: GPUTextureFormat): number {
  if (format === 'rgba32float') return 16;
  if (format === 'rgba16float' || format === 'rg32float') return 8;
  if (format === 'r16float') return 2;
  if (format === 'r8unorm') return 1;
  return 4;
}
export function textureStats(device: GPUDevice) { return { ...(devices.get(device) ?? { bytes: 0, peakBytes: 0, created: 0, destroyed: 0 }) }; }
export function createTexture(device: GPUDevice, descriptor: GPUTextureDescriptor): GPUTexture {
  const texture = device.createTexture(descriptor), bpp = bytesPerPixel(descriptor.format);
  const bytes = texture.width * texture.height * texture.depthOrArrayLayers * bpp;
  let stats = devices.get(device); if (!stats) devices.set(device, stats = { bytes: 0, peakBytes: 0, created: 0, destroyed: 0 });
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

export function releasePooledTexture(device: GPUDevice, texture: GPUTexture | null): void {
  if (!texture) return;
  const entry = textures.get(texture);
  if (!entry || entry.device !== device) { destroyTexture(texture); return; }
  const pool = poolOf(device);
  const bytes = entry.bytes;
  if (bytes > EFFECT_POOL_BUDGET / 2) { destroyTexture(texture); return; }
  // Evict oldest buckets if over budget
  while (pool.bytes + bytes > EFFECT_POOL_BUDGET && pool.buckets.size > 0) {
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
