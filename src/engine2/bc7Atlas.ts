/**
 * Leap 2: Hardware-compressed BC7 (`bc7-rgba-unorm`) VRAM atlas + real-time GPU
 * Mode-6 BC7 compute encoder (1 byte/px = 4× VRAM & bandwidth savings vs RGBA8).
 *
 * Mode 6 encodes 1 subset with 7-bit RGBA endpoints + 1 unique P-bit per endpoint
 * (effective 8-bit RGBA endpoints) and 4-bit per-pixel interpolation indices
 * (16 bytes per 4×4 block = 64 KiB per 256×256 tile instead of 256 KiB).
 */

const BC7_MODE6_ENCODE_WGSL = /* wgsl */ `
@group(0) @binding(0) var srcTile: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> outBlocks: array<vec4u>; // 16 bytes (4 x u32) per 4x4 block

// Pack a bitfield val of bits width starting at bit offset bitPos in a 128-bit block (4 x u32).
fn putBits(block: ptr<function, vec4u>, bitPos: ptr<function, u32>, val: u32, bits: u32) {
  let pos = *bitPos;
  let word = pos / 32u;
  let shift = pos % 32u;
  let masked = val & ((1u << bits) - 1u);
  (*block)[word] |= masked << shift;
  if (shift + bits > 32u && word < 3u) {
    (*block)[word + 1u] |= masked >> (32u - shift);
  }
  *bitPos = pos + bits;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  // 256x256 tile -> 64x64 blocks of 4x4 pixels.
  if (gid.x >= 64u || gid.y >= 64u) { return; }
  let bx = i32(gid.x * 4u);
  let by = i32(gid.y * 4u);

  var px: array<vec4f, 16>;
  var minC = vec4f(1.0);
  var maxC = vec4f(0.0);
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) {
      let c = clamp(textureLoad(srcTile, vec2i(bx + x, by + y), 0), vec4f(0.0), vec4f(1.0));
      px[y * 4 + x] = c;
      minC = min(minC, c);
      maxC = max(maxC, c);
    }
  }

  // Quantize endpoints to 8-bit (top 7 bits = endpoint, LSB = P-bit).
  var e0 = vec4u(clamp(round(minC * 255.0), vec4f(0.0), vec4f(255.0)));
  var e1 = vec4u(clamp(round(maxC * 255.0), vec4f(0.0), vec4f(255.0)));

  var dir = maxC - minC;
  let lenSq = dot(dir, dir);
  let invLenSq = select(0.0, 1.0 / lenSq, lenSq > 1e-6);

  var indices: array<u32, 16>;
  for (var i = 0; i < 16; i++) {
    let t = clamp(dot(px[i] - minC, dir) * invLenSq, 0.0, 1.0);
    indices[i] = u32(round(t * 15.0));
  }

  // Anchor index 0 must have MSB == 0 (<= 7); if >= 8, swap endpoints and invert all indices.
  if (indices[0] >= 8u) {
    let tmp = e0;
    e0 = e1;
    e1 = tmp;
    for (var i = 0; i < 16; i++) {
      indices[i] = 15u - indices[i];
    }
  }

  var blk = vec4u(0u);
  var bp = 0u;
  // Mode 6 header: 0b1000000 (7 bits: 6 zeros followed by 1).
  putBits(&blk, &bp, 64u, 7u);
  // Endpoints: R0(7), R1(7), G0(7), G1(7), B0(7), B1(7), A0(7), A1(7).
  putBits(&blk, &bp, e0.r >> 1u, 7u);
  putBits(&blk, &bp, e1.r >> 1u, 7u);
  putBits(&blk, &bp, e0.g >> 1u, 7u);
  putBits(&blk, &bp, e1.g >> 1u, 7u);
  putBits(&blk, &bp, e0.b >> 1u, 7u);
  putBits(&blk, &bp, e1.b >> 1u, 7u);
  putBits(&blk, &bp, e0.a >> 1u, 7u);
  putBits(&blk, &bp, e1.a >> 1u, 7u);
  // Unique P-bits: P0(1), P1(1).
  putBits(&blk, &bp, e0.r & 1u, 1u);
  putBits(&blk, &bp, e1.r & 1u, 1u);
  // Indices: anchor index 0 is 3 bits, remaining 15 indices are 4 bits each (total 63 bits -> 128 bits exact).
  putBits(&blk, &bp, indices[0] & 7u, 3u);
  for (var i = 1; i < 16; i++) {
    putBits(&blk, &bp, indices[i] & 15u, 4u);
  }

  outBlocks[gid.y * 64u + gid.x] = blk;
}
`;

export const BC7_TILE_BYTES = 64 * 64 * 16; // 65,536 bytes (4x smaller than 256 KiB RGBA8)

const BC7_DECODE_BLIT_WGSL = /* wgsl */ `
struct BlitParams { ox: i32, oy: i32, slice: i32, pad: i32 }
@group(0) @binding(0) var bc7Atlas: texture_2d_array<f32>;
@group(0) @binding(1) var<uniform> u: BlitParams;
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let local = vec2i(floor(pos.xy)) & vec2i(255);
  return textureLoad(bc7Atlas, vec2i(u.ox, u.oy) + local, u.slice, 0);
}
`;

/**
 * Hardware-compressed BC7 tile atlas (512×512×slices = 4 tiles per slice, 64 KiB/tile).
 * Encodes uploaded RGBA8 tiles to BC7 Mode 6 directly on the GPU in 1 compute pass.
 */
export class Engine2Bc7Atlas {
  readonly supported: boolean;
  readonly texture: GPUTexture | null = null;
  private readonly encodePipe: GPUComputePipeline | null = null;
  private readonly decodePipe: GPURenderPipeline | null = null;
  private readonly decodeParamBuf: GPUBuffer | null = null;
  private readonly stagingTex: GPUTexture | null = null;
  private readonly blockBuf: GPUBuffer | null = null;
  readonly capacity: number;
  private nextPage = 0;

  constructor(private readonly device: GPUDevice, maxPages = 512) {
    this.supported = device.features.has('texture-compression-bc');
    this.capacity = Math.max(4, Math.ceil(maxPages / 4) * 4);
    if (!this.supported) return;

    const slices = this.capacity / 4;
    this.texture = device.createTexture({
      size: [512, 512, slices],
      format: 'bc7-rgba-unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.stagingTex = device.createTexture({
      size: [256, 256],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.blockBuf = device.createBuffer({
      size: BC7_TILE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    this.encodePipe = device.createComputePipeline({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: BC7_MODE6_ENCODE_WGSL }), entryPoint: 'main' },
    });
    const decodeMod = device.createShaderModule({ code: BC7_DECODE_BLIT_WGSL });
    this.decodePipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: decodeMod, entryPoint: 'vertex' },
      fragment: { module: decodeMod, entryPoint: 'fragment', targets: [{ format: 'rgba8unorm' }] },
    });
    this.decodeParamBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  get bytesPerTile(): number {
    return this.supported ? BC7_TILE_BYTES : 256 * 256 * 4;
  }

  /** Encode a 256×256 premultiplied RGBA8 tile into a BC7 page on the GPU. Returns page index or -1 when full. */
  encodeAndUploadTile(rgbaPremul: Uint8Array<ArrayBuffer>, targetPage?: number): number {
    if (!this.supported || !this.texture || !this.stagingTex || !this.blockBuf || !this.encodePipe) return -1;
    let page: number;
    if (targetPage !== undefined) {
      if (targetPage < 0 || targetPage >= this.capacity) return -1;
      page = targetPage;
    } else {
      if (this.nextPage >= this.capacity) return -1;
      page = this.nextPage++;
    }

    this.device.queue.writeTexture(
      { texture: this.stagingTex },
      rgbaPremul,
      { bytesPerRow: 256 * 4, rowsPerImage: 256 },
      [256, 256],
    );
    this.dispatchEncodeStaging(page);
    return page;
  }

  /** Compress an existing 256×256 page from an RGBA8 atlas directly into a BC7 page on the GPU (zero CPU/PCIe traffic). */
  encodeFromAtlasPage(srcAtlas: GPUTexture, srcPage: number, targetPage?: number): number {
    if (!this.supported || !this.texture || !this.stagingTex || !this.blockBuf || !this.encodePipe) return -1;
    let page: number;
    if (targetPage !== undefined) {
      if (targetPage < 0 || targetPage >= this.capacity) return -1;
      page = targetPage;
    } else {
      if (this.nextPage >= this.capacity) return -1;
      page = this.nextPage++;
    }
    const enc = this.device.createCommandEncoder();
    enc.copyTextureToTexture(
      { texture: srcAtlas, origin: [(srcPage % 2) * 256, (Math.floor(srcPage / 2) % 2) * 256, Math.floor(srcPage / 4)] },
      { texture: this.stagingTex, origin: [0, 0, 0] },
      [256, 256, 1],
    );
    this.encodeStagingInto(enc, page);
    this.device.queue.submit([enc.finish()]);
    return page;
  }

  /** Hardware-decompress a BC7 page straight into a 256×256 page of an RGBA8 atlas (zero CPU decode / PCIe upload). */
  decodeToAtlasPage(bc7Page: number, dstAtlas: GPUTexture, dstPage: number): boolean {
    if (!this.supported || !this.texture || !this.decodePipe || !this.decodeParamBuf) return false;
    const bx = (bc7Page % 2) * 256;
    const by = (Math.floor(bc7Page / 2) % 2) * 256;
    const bSlice = Math.floor(bc7Page / 4);
    this.device.queue.writeBuffer(this.decodeParamBuf, 0, new Int32Array([bx, by, bSlice, 0]));

    const dx = (dstPage % 2) * 256;
    const dy = (Math.floor(dstPage / 2) % 2) * 256;
    const dSlice = Math.floor(dstPage / 4);
    const enc = this.device.createCommandEncoder();
    const bg = this.device.createBindGroup({
      layout: this.decodePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.texture.createView({ dimension: '2d-array' }) },
        { binding: 1, resource: { buffer: this.decodeParamBuf } },
      ],
    });
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: dstAtlas.createView({ dimension: '2d', baseArrayLayer: dSlice, arrayLayerCount: 1 }),
        loadOp: 'load',
        storeOp: 'store',
      }],
    });
    pass.setViewport(dx, dy, 256, 256, 0, 1);
    pass.setScissorRect(dx, dy, 256, 256);
    pass.setPipeline(this.decodePipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([enc.finish()]);
    return true;
  }

  private dispatchEncodeStaging(page: number): void {
    const enc = this.device.createCommandEncoder();
    this.encodeStagingInto(enc, page);
    this.device.queue.submit([enc.finish()]);
  }

  private encodeStagingInto(enc: GPUCommandEncoder, page: number): void {
    const pass = enc.beginComputePass();
    pass.setPipeline(this.encodePipe!);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.encodePipe!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.stagingTex!.createView() },
          { binding: 1, resource: { buffer: this.blockBuf! } },
        ],
      }),
    );
    pass.dispatchWorkgroups(8, 8, 1); // 64x64 BC7 blocks
    pass.end();

    const ox = (page % 2) * 256;
    const oy = (Math.floor(page / 2) % 2) * 256;
    const slice = Math.floor(page / 4);
    enc.copyBufferToTexture(
      { buffer: this.blockBuf!, bytesPerRow: 64 * 16, rowsPerImage: 64 },
      { texture: this.texture!, origin: [ox, oy, slice] },
      [256, 256, 1],
    );
  }

  destroy(): void {
    this.texture?.destroy();
    this.stagingTex?.destroy();
    this.blockBuf?.destroy();
    this.decodeParamBuf?.destroy();
  }
}
