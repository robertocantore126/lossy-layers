/**
 * Uniforms and tables for many small passes, packed into a few large buffers.
 *
 * A cell over thousands of layers records thousands of passes; one buffer
 * and one writeBuffer each made the API calls, not the GPU, the cost of a
 * tile. Data is copied here, every binding points at its aligned offset, and
 * upload() writes each chunk once, before the commands reading it are
 * submitted. Chunks written are never appended to again.
 */
export class Arena {
  private chunks: { buffer: GPUBuffer; data: Uint8Array<ArrayBuffer>; used: number; uploaded: boolean }[] = [];
  private current: Arena['chunks'][number] | null = null;
  constructor(private device: GPUDevice, private chunkSize = 4 << 20) {}
  /** A binding for `data`, 256-byte aligned as uniform and storage offsets must be. */
  alloc(data: ArrayBufferView): { buffer: GPUBuffer; offset: number; size: number } {
    const size = Math.max(16, Math.ceil(data.byteLength / 16) * 16);
    let c = this.current, offset = c ? Math.ceil(c.used / 256) * 256 : 0;
    if (!c || offset + size > c.data.byteLength) {
      const bytes = Math.max(this.chunkSize, size);
      c = { buffer: this.device.createBuffer({ size: bytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }), data: new Uint8Array(bytes), used: 0, uploaded: false };
      this.chunks.push(c); this.current = c; offset = 0;
    }
    c.data.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset); c.used = offset + size;
    return { buffer: c.buffer, offset, size };
  }
  /** Write what was packed since the last upload; call before every submit. */
  upload(): void {
    for (const c of this.chunks) if (!c.uploaded && c.used) { this.device.queue.writeBuffer(c.buffer, 0, c.data, 0, c.used); c.uploaded = true; }
    this.current = null;
  }
  destroy(): void { for (const c of this.chunks) c.buffer.destroy(); this.chunks = []; this.current = null; }
}

const views = new WeakMap<GPUTexture, GPUTextureView>();
/** One default view per texture, instead of a new one at every binding. */
export function viewOf(texture: GPUTexture): GPUTextureView { let v = views.get(texture); if (!v) { v = texture.createView(); views.set(texture, v); } return v; }
