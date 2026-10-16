/** Account owned textures, including effect temporaries. Swapchain images are
 * browser-owned and excluded. Counters survive document clear, not the device. */
const devices = new WeakMap<GPUDevice, { bytes: number; peakBytes: number; created: number; destroyed: number }>();
const textures = new WeakMap<GPUTexture, { device: GPUDevice; bytes: number }>();
export function textureStats(device: GPUDevice) { return { ...(devices.get(device) ?? { bytes: 0, peakBytes: 0, created: 0, destroyed: 0 }) }; }
export function createTexture(device: GPUDevice, descriptor: GPUTextureDescriptor): GPUTexture {
  const texture = device.createTexture(descriptor), bpp = descriptor.format === 'rgba32float' ? 16 : descriptor.format === 'rgba16float' ? 8 : 4;
  const bytes = texture.width * texture.height * texture.depthOrArrayLayers * bpp;
  let stats = devices.get(device); if (!stats) devices.set(device, stats = { bytes: 0, peakBytes: 0, created: 0, destroyed: 0 });
  stats.bytes += bytes; stats.peakBytes = Math.max(stats.peakBytes, stats.bytes); stats.created++; textures.set(texture, { device, bytes }); return texture;
}
export function destroyTexture(texture: GPUTexture | null): void {
  if (!texture) return; const entry = textures.get(texture); if (!entry) return;
  const stats = devices.get(entry.device)!; stats.bytes -= entry.bytes; stats.destroyed++; textures.delete(texture); texture.destroy();
}
