/**
 * Leap 4: Zero-CPU-Readback GPU-Direct Photo Decode.
 *
 * Uses Chromium's hardware-accelerated `createImageBitmap(blob, { imageOrientation:
 * 'from-image', colorSpaceConversion: 'default' })` + `device.queue.copyExternalImageToTexture()`
 * to copy decoded photo pixels GPU-to-GPU straight into WebGPU textures with ZERO
 * `OffscreenCanvas` and ZERO `getImageData()` CPU readback.
 *
 * The original `Blob` is retained lazily so the shared wasm64/OPFS editing copy is
 * only materialized on demand if/when the user edits that layer's pixels.
 */

export interface GpuDirectPhoto {
  width: number;
  height: number;
  texture: GPUTexture;
  /** Original compressed blob retained for lazy CPU/wasm64 materialization only if edited. */
  sourceBlob: Blob;
  decodeMs: number;
  uploadMs: number;
}

/**
 * Decode a single photo Blob directly onto the GPU with zero CPU pixel readback.
 * Respects EXIF orientation and color profiles identically to Lossy's importer.
 */
export async function decodePhotoDirectToGpu(device: GPUDevice, blob: Blob): Promise<GpuDirectPhoto> {
  const t0 = performance.now();
  const bitmap = await createImageBitmap(blob, {
    imageOrientation: 'from-image',
    colorSpaceConversion: 'default',
  });
  const decodeMs = performance.now() - t0;

  const t1 = performance.now();
  const maxDim = device.limits.maxTextureDimension2D;
  const w = Math.min(bitmap.width, maxDim);
  const h = Math.min(bitmap.height, maxDim);
  const texture = device.createTexture({
    size: [w, h],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });

  device.queue.copyExternalImageToTexture(
    { source: bitmap },
    { texture, premultipliedAlpha: true },
    [w, h],
  );
  bitmap.close();
  const uploadMs = performance.now() - t1;

  return { width: w, height: h, texture, sourceBlob: blob, decodeMs, uploadMs };
}

/**
 * Decode multiple photos concurrently straight onto the GPU (zero CPU readbacks).
 */
export async function decodePhotosDirectToGpu(
  device: GPUDevice,
  blobs: readonly Blob[],
  maxConcurrent = 4,
): Promise<GpuDirectPhoto[]> {
  const results = new Array<GpuDirectPhoto>(blobs.length);
  let next = 0;
  const worker = async () => {
    while (next < blobs.length) {
      const idx = next++;
      results[idx] = await decodePhotoDirectToGpu(device, blobs[idx]!);
    }
  };
  const lanes = Array.from({ length: Math.min(maxConcurrent, blobs.length) }, () => worker());
  await Promise.all(lanes);
  return results;
}
