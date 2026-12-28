import type { Rect } from '../core/rect';
import type { Arena } from './arena';

/** Transform bounding box parameters passed to the GPU worker for zero-separation rendering (8.3). */
export interface EngineTransformBox {
  cx: number;
  cy: number;
  width: number;
  height: number;
  angle: number;
  activeHandle: number;
  dpr: number;
}

const TRANSFORM_OVERLAY_WGSL = /* wgsl */ `
struct Params {
  ndc: vec4<f32>,
  viewOrigin: vec2<f32>,
  viewScale: f32,
  dpr: f32,
  center: vec2<f32>,
  halfSize: vec2<f32>,
  rot: vec2<f32>,
  activeHandle: i32,
  _pad: i32,
};

@group(0) @binding(0) var<uniform> u: Params;

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(u.ndc.x, u.ndc.y),
    vec2<f32>(u.ndc.z, u.ndc.y),
    vec2<f32>(u.ndc.x, u.ndc.w),
    vec2<f32>(u.ndc.x, u.ndc.w),
    vec2<f32>(u.ndc.z, u.ndc.y),
    vec2<f32>(u.ndc.z, u.ndc.w),
  );
  return vec4<f32>(corners[vid], 0.0, 1.0);
}

fn sdBox(p: vec2<f32>, b: vec2<f32>) -> f32 {
  let d = abs(p) - b;
  return length(max(d, vec2<f32>(0.0))) + min(max(d.x, d.y), 0.0);
}

fn over(dst: vec4<f32>, rgb: vec3<f32>, a: f32) -> vec4<f32> {
  let ca = clamp(a, 0.0, 1.0);
  return vec4<f32>(rgb * ca + dst.rgb * (1.0 - ca), ca + dst.a * (1.0 - ca));
}

@fragment
fn fs(@builtin(position) frag: vec4<f32>) -> @location(0) vec4<f32> {
  let doc = u.viewOrigin + frag.xy / u.viewScale;
  let rel = doc - u.center;
  let cssScale = u.viewScale / u.dpr;
  let p = vec2<f32>(
    rel.x * u.rot.x + rel.y * u.rot.y,
    -rel.x * u.rot.y + rel.y * u.rot.x,
  ) * cssScale;

  let aa = max(0.35, 0.75 / u.dpr);
  let accent = vec3<f32>(0.2314, 0.6196, 1.0);
  var col = vec4<f32>(0.0);

  // Bounding box: subtle dark halo + 1.25px accent stroke.
  let dBox = abs(sdBox(p, u.halfSize));
  col = over(col, vec3<f32>(0.0), 0.45 * (1.0 - smoothstep(1.25 - aa, 1.25 + aa, dBox)));
  col = over(col, accent, 1.0 - smoothstep(0.625 - aa, 0.625 + aa, dBox));

  // Center pivot reticle when the box is large enough on screen.
  if (min(u.halfSize.x, u.halfSize.y) * 2.0 >= 28.0) {
    let dCirc = abs(length(p) - 4.0);
    let dH = sdBox(p, vec2<f32>(6.5, 0.0));
    let dV = sdBox(p, vec2<f32>(0.0, 6.5));
    let dRet = min(dCirc, min(dH, dV));
    col = over(col, vec3<f32>(0.0), 0.5 * (1.0 - smoothstep(1.1 - aa, 1.1 + aa, dRet)));
    col = over(col, vec3<f32>(1.0), 1.0 - smoothstep(0.55 - aa, 0.55 + aa, dRet));
  }

  // 7x7 square handles (corners always shown; midpoints hidden on tight boxes).
  let showMidX = u.halfSize.x * 2.0 >= 36.0;
  let showMidY = u.halfSize.y * 2.0 >= 36.0;
  var offsets = array<vec2<f32>, 8>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 0.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  0.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>( 0.0,  1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>(-1.0,  0.0),
  );

  for (var i: i32 = 0; i < 8; i = i + 1) {
    let o = offsets[i];
    if (o.x == 0.0 && !showMidX) { continue; }
    if (o.y == 0.0 && !showMidY) { continue; }
    let hp = p - vec2<f32>(o.x * u.halfSize.x, o.y * u.halfSize.y);
    let dSh = sdBox(hp - vec2<f32>(0.0, 0.75), vec2<f32>(4.0, 4.0));
    col = over(col, vec3<f32>(0.0), 0.35 * (1.0 - smoothstep(-aa, aa, dSh)));
    let dHandle = sdBox(hp, vec2<f32>(3.5, 3.5));
    let isActive = i == u.activeHandle;
    let fillCol = select(vec3<f32>(1.0), accent, isActive);
    let strokeCol = select(accent, vec3<f32>(1.0), isActive);
    col = over(col, fillCol, 1.0 - smoothstep(-aa, aa, dHandle));
    col = over(col, strokeCol, 1.0 - smoothstep(0.7 - aa, 0.7 + aa, abs(dHandle)));
  }

  return col;
}
`;

const pipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, GPURenderPipeline>>();

function getPipeline(device: GPUDevice, format: GPUTextureFormat): GPURenderPipeline {
  let map = pipelines.get(device);
  if (!map) { map = new Map(); pipelines.set(device, map); }
  let pipeline = map.get(format);
  if (!pipeline) {
    const module = device.createShaderModule({ code: TRANSFORM_OVERLAY_WGSL });
    pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [{
          format,
          blend: {
            color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list' },
    });
    map.set(format, pipeline);
  }
  return pipeline;
}

/** 5.6: Precompile the transform overlay pipeline asynchronously during GPU init. */
export async function warmTransformOverlayPipeline(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  let map = pipelines.get(device);
  if (!map) { map = new Map(); pipelines.set(device, map); }
  if (map.has(format)) return;
  const module = device.createShaderModule({ code: TRANSFORM_OVERLAY_WGSL });
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: {
      module,
      entryPoint: 'fs',
      targets: [{
        format,
        blend: {
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list' },
  });
  if (!map.has(format)) map.set(format, pipeline);
}

/**
 * Draw the cphoto-style transform bounding box, center reticle, and 7x7 handles
 * directly onto the swapchain `output` texture in the exact same WebGPU submit
 * as the layers (8.3).
 */
export function drawTransformOverlay(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  arena: Arena,
  output: GPUTexture,
  format: GPUTextureFormat,
  view: { rect: Rect; scale: number },
  box: EngineTransformBox,
): void {
  const targetW = output.width, targetH = output.height;
  if (targetW <= 0 || targetH <= 0 || view.scale <= 0) return;
  const dpr = Math.max(0.5, box.dpr || 1);
  const cos = Math.cos(box.angle), sin = Math.sin(box.angle);
  const hwDoc = Math.abs(box.width) * 0.5, hhDoc = Math.abs(box.height) * 0.5;
  // Tight screen-pixel AABB of the rotated box + 16 CSS px margin for handles/shadow.
  const exDoc = hwDoc * Math.abs(cos) + hhDoc * Math.abs(sin);
  const eyDoc = hwDoc * Math.abs(sin) + hhDoc * Math.abs(cos);
  const padPx = 16 * dpr;
  const px0 = Math.max(0, Math.floor((box.cx - exDoc - view.rect.x) * view.scale - padPx));
  const py0 = Math.max(0, Math.floor((box.cy - eyDoc - view.rect.y) * view.scale - padPx));
  const px1 = Math.min(targetW, Math.ceil((box.cx + exDoc - view.rect.x) * view.scale + padPx));
  const py1 = Math.min(targetH, Math.ceil((box.cy + eyDoc - view.rect.y) * view.scale + padPx));
  if (px1 <= px0 || py1 <= py0) return;

  // Convert screen pixel bounds to WebGPU NDC (-1..1, Y up).
  const ndcX0 = (px0 / targetW) * 2 - 1;
  const ndcX1 = (px1 / targetW) * 2 - 1;
  const ndcY0 = 1 - (py1 / targetH) * 2;
  const ndcY1 = 1 - (py0 / targetH) * 2;

  const cssScale = view.scale / dpr;
  const buf = new ArrayBuffer(64);
  const f32 = new Float32Array(buf);
  const i32 = new Int32Array(buf);
  f32[0] = ndcX0; f32[1] = ndcY0; f32[2] = ndcX1; f32[3] = ndcY1;
  f32[4] = view.rect.x; f32[5] = view.rect.y;
  f32[6] = view.scale; f32[7] = dpr;
  f32[8] = box.cx; f32[9] = box.cy;
  f32[10] = hwDoc * cssScale; f32[11] = hhDoc * cssScale;
  f32[12] = cos; f32[13] = sin;
  i32[14] = box.activeHandle; i32[15] = 0;

  const uniform = arena.alloc(new Uint8Array(buf));
  const pipeline = getPipeline(device, format);
  const pass = encoder.beginRenderPass({
    colorAttachments: [{
      view: output.createView(),
      loadOp: 'load',
      storeOp: 'store',
    }],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: uniform }],
  }));
  pass.draw(6);
  pass.end();
}
