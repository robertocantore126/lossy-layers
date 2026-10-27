export interface FlagSpec { default: boolean | number; description: string }
export const flagRegistry: Record<string, FlagSpec> = {
  wasmPumpWorkers: { default: 0, description: 'Independent WASM workers for bounded LZ4 pump jobs (0: serial, opt in)' },
  coiShim: { default: false, description: 'Opt-in COI service worker on headerless hosts; one reload attempt, never in opaque origins' },
  gpuCompose: { default: false, description: 'WebGPU composition (opt in until stress speed and memory gates pass)' },
  gpuMemMb: { default: 0, description: 'GPU resident page budget in MB (0: 75% of memory budget, capped by adapter)' },
  gpuGraph: { default: false, description: 'Experimental GPU node render graph (decision gates pending)' },
  gpuNodeMb: { default: 0, description: 'GPU node texture budget in MB (0: 25% of memory budget)' },
  gpuEngine: { default: false, description: 'View composed by the GPU render graph in a worker (opt in until its gates pass)' },
  gpuEngineMinLayers: { default: 1024, description: 'Smallest layer count the GPU engine composes when admitByCost is off' },
  admitByCost: { default: true, description: 'Choose the view path by the layer pixels a frame moves, not by layer count' },
  workerMinCost: { default: 24, description: 'Layer-megapixels per frame at which the view worker takes over' },
  workerMinDocMP: { default: 8, description: 'Smallest document (MP) the view worker composes' },
  engineMinCost: { default: 64, description: 'Layer-megapixels per frame at which the GPU engine takes over' },
  engineMinDocMP: { default: 16, description: 'Smallest document (MP) the GPU engine composes' },
  groupFxCache: { default: true, description: 'Cache document-resolution group effects across camera changes' },
  tilePyramid: { default: true, description: 'Document-space tiled view pyramid' },
  viewWorkers: { default: 0, description: 'View worker count (0: automatic, 1: serial)' },
  viewWorkerTiles: { default: false, description: 'Send immutable tiles to CPU view workers without materializing whole layers' },
  histBudget: { default: true, description: 'Bound history memory' },
  memMb: { default: 0, description: 'Memory budget in MB (0: automatic)' },
  wasmStore: { default: true, description: 'Tile warm and cold tiers in the WASM store (worker + OPFS) instead of deflate + scratch.worker; falls back to them when the store cannot start' },
  wasmScratchMb: { default: 2048, description: 'Scratch limit for the WASM tile store, in MB' },
  wasmPaint: { default: true, description: 'Commit a brush or eraser stroke as a coverage mask into the WASM tile store instead of a canvas (needs wasmStore)' },
  wasmRegions: { default: false, description: 'Bounded Rust region filters in the tile-store worker (needs wasmStore)' },
  tileFilterWorkers: { default: false, description: 'Run bounded tile filter blocks in parallel workers (experimental; parity and speed gates required)' },
  tileFilters: { default: false, description: 'Run halo filters on tiled layers one tile at a time, without a layer-sized canvas (always on above 16384 px)' },
  tileClip: { default: false, description: 'Clip painting to the selection through mask tiles instead of a layer-sized mask canvas (always on above 16384 px)' },
  regionRetouch: { default: false, description: 'Retouch tools work on a growing region instead of a whole-layer canvas (always on above 16384 px)' },
  tileFlood: { default: false, description: 'Bucket, magic eraser and magic wand flood the tiles instead of a whole-layer canvas (always on above 16384 px)' },
  tileObjectSource: { default: false, description: 'Object Selection and Subject use bounded model inputs and tiled masks (always on above 16384 px)' },
  tileCopyMerged: { default: false, description: 'Copy Merged composes only the selected region (always on above 16384 px)' },
  parallelFlatten: { default: false, description: 'Merge Visible and Flatten compose their bands in region workers at once (M6)' },
  flattenWorkers: { default: 0, description: 'Region workers for parallelFlatten (0: hardware threads - 1, at most 4)' },
  boundedLayerStyles: { default: false, description: 'Render styled tiled layers from bounded bands (always on above 16384 px)' },
  wasmGpuEngine: { default: false, description: 'GPU engine hosted by the tile-store worker, with direct WASM uploads (needs wasmStore and gpuEngine)' },
  gpuDamage: { default: true, description: 'GPU compositor keeps its last frame and redraws only the area the scene changed' },
  historyStates: { default: 30, description: 'Maximum history states' },
  ...Object.fromEntries([
    ['sparseStroke', 'Grow stroke buffers around painted pixels'],
    ['resolveRegion', 'Resolve masks inside damage'], ['regionBuffers', 'Region-sized group buffers'],
    ['viewCopyRegion', 'Copy display damage only'], ['crunchPingPong', 'Reuse encoding buffers'],
    ['fxBudget', 'Bound effects cache'], ['glAdjust', 'WebGL adjustments'],
    ['idleSettle', 'Crop layers in idle time'], ['viewComposite', 'Compose at screen resolution'],
    ['layerMips', 'Cache layer mipmaps'], ['crunchCells', 'Encode visible cells first'],
    ['fullEncodeIdle', 'Defer full preview encoding'], ['wasmCodec', 'Worker WASM encoding'],
    ['streamEncode', 'Export JPEG using bounded scanline bands'], ['bandCompose', 'Compose flatten and project thumbnails in bands'],
    ['filterWorkers', 'Run pure filters in workers'], ['styleWorkers', 'Render complex view styles in workers'], ['tiles', 'Sparse copy-on-write tiles'],
    ['lazyOpen', 'Decode project tiles on demand'],
    ['scratchDisk', 'Allow OPFS scratch storage'],
  ].map(([name, description]) => [name!, { default: true, description: description! }])),
};

let sessionFlags: Record<string, boolean | number> | null = null;
export function saveFlags(values: Record<string, boolean | number>): void {
  try { localStorage.setItem('lossy-layers.flags', JSON.stringify(values)); sessionFlags = null; }
  catch { sessionFlags = { ...values }; }
}
export function storedFlags(): Record<string, boolean | number> {
  if (sessionFlags) return { ...sessionFlags };
  try {
    const v: unknown = JSON.parse(localStorage.getItem('lossy-layers.flags') ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, boolean | number> : {};
  } catch { return {}; }
}

function value(name: string): unknown {
  let v: unknown = storedFlags()[name] ?? flagRegistry[name]?.default;
  for (const token of new URLSearchParams(globalThis.location?.search ?? '').get('perf')?.split(',') ?? []) {
    if (token === name) v = true;
    else if (token === `-${name}`) v = false;
    else if (token.startsWith(`${name}=`)) v = Number(token.slice(name.length + 1));
  }
  return v;
}
// Opaque Artifact sandboxes reject module workers, including blob workers.
// Keep the browser encoder/raster model available even with saved experimental preferences.
const workerFeatures = new Set(['tileFilterWorkers','wasmCodec','streamEncode','filterWorkers','styleWorkers','tiles','lazyOpen','scratchDisk','wasmStore','wasmPaint','wasmRegions','wasmGpuEngine']);
export function flag(name: string): boolean {
  if (globalThis.origin === 'null' && workerFeatures.has(name)) return false;
  return value(name) === true;
}
export function flagNumber(name: string, def: number): number {
  const v = value(name);
  return typeof v === 'number' && Number.isFinite(v) ? v : def;
}
