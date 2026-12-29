export interface FlagSpec { default: boolean | number; description: string }
export const flagRegistry: Record<string, FlagSpec> = {
  engine2: { default: false, description: 'New tile-based single-pass WebGPU + shared wasm64 engine' },
  engine2DirectCanvas: { default: false, description: 'Engine 2 (opt-in): render straight to a transferred OffscreenCanvas instead of presenting ImageBitmaps' },
  wasmPumpWorkers: { default: 2, description: 'Independent WASM workers for bounded LZ4 pump jobs (0: serial)' },
  coiShim: { default: true, description: 'COI service worker on headerless hosts; one reload attempt, never in opaque origins' },
  gpuCompose: { default: true, description: 'WebGPU composition' },
  gpuRestView: { default: false, description: 'Lay a GPU-composed frame over the view once it rests (off: the two renderers disagree below 1:4 and under hue/saturation/color/luminosity, so every click and zoom swapped pictures)' },
  gpuMemMb: { default: 0, description: 'GPU resident page budget in MB (0: 75% of memory budget, capped by adapter)' },
  gpuGraph: { default: true, description: 'GPU node render graph' },
  gpuRectCore: { default: true, description: 'Display list, instanced hardware-blended layer rectangles, and rect-copy for difficult blend modes (1.1, 1.2, 1.3, 1.5)' },
  gpuTileCompose: { default: true, description: 'GPU-driven 16x16 block-binned single-pass tile compositor for arbitrary-length mixed-blend layer runs' },
  flatSceneTable: { default: true, description: 'Flat TypedArray scene table in GPUCompositor to eliminate per-frame JS object allocations at 4,000-10,000 layers' },
  sharedTileBuffers: { default: true, description: 'Zero-copy SharedArrayBuffer tile slab for decode and kernel workers when crossOriginIsolated' },
  inkAhead: { default: true, description: 'N8: Draw newest Normal-mode brush dabs ahead of the engine on a desynchronized low-latency overlay canvas' },
  inkAheadPredict: { default: true, description: 'N8: Include PointerEvent.getPredictedEvents() on the ink-ahead overlay (cleared on next real event)' },
  gpuComputeFilters: { default: true, description: 'Run heavy blur/sharpen filters (Gaussian, Box, Motion, Unsharp Mask, High Pass) in WebGPU compute shaders' },
  gpuBc7Pages: { default: false, description: 'Keep evicted tiles compressed as BC7 on the GPU. Lossy: a tile read back is up to 171 of 255 levels off at colour edges, also in the finished picture' },
  fileMipTiles: { default: true, description: 'Store reduced 64x64 (m4) tile mipmaps in .lossy files so opening at Fit avoids unpacking full 256x256 tiles' },
  lossyFormatV2: { default: false, description: 'Write .lossy Container v2 (binary FlatSceneTable + sorted tileIndex + 1/2..1/16 mipmaps + 64B footer); v2 reader is always enabled' },
  displayP3: { default: false, description: 'Configure WebGPU presentation canvases for Display-P3 wide-gamut color space when supported' },
  gpuGroupTiles: { default: true, description: 'Cache large unstyled groups as 256px tiles in a shared GPU pool, rendering only visible tiles (1.4)' },
  visibleStyledGroups: { default: true, description: 'Draw only the visible part (+ effect reach) of large groups that need a picture of their own, instead of the whole group' },
  visibleHugeEffects: { default: true, description: 'Draw only the visible part (+ effect reach) of effects on huge layers instead of the whole layer' },
  gpuUnifiedBudget: { default: true, description: 'One graphics memory limit for everything on the GPU (caches and temporary pictures), evicting and flushing before allocations exceed the budget' },
  batchedGpuEffects: { default: true, description: '2.1: Shelf-pack pending styled leaves into a shared atlas and run batched Gaussian blur + shade passes' },
  gpuDragMatrix: { default: true, description: '4.1: Apply a shared GPU drag matrix in rectRenderer for dragged plain leaves without cloning the document or invalidating the display list' },
  chainAdjustments: { default: true, description: '7.4: Merge consecutive full-opacity Normal unmasked colour-map adjustment layers into one 33x33x33 3D LUT pass' },
  opaqueOcclusion: { default: true, description: '1.6: Skip layers completely covered by an opaque unmasked Normal layer above them in the current tile/dirty rect' },
  visibleFilterPreview: { default: true, description: 'N7: Crop filter dialog live preview to the visible viewport area + filter halo when zoomed in on large layers' },
  prewarmNextZoom: { default: true, description: '3.5: Pre-warm the next zoom step (in/out) during idle time in backgroundWarm mode so zoom hits warm caches' },
  wheelZoomDebounce: { default: true, description: 'N14.5: Keep wheel-zoom frames in fast/draft mode while scrolling and settle exact 100 ms after the wheel rests' },
  pointerSharpen: { default: true, description: 'Sharpen view tiles progressively from the pointer outwards on zoom/pan while keeping the draft picture around the edges' },
  gpuStagingRing: { default: true, description: '6.4: Reuse pre-allocated staging buffers and fast opaque/transparent premultiply loops for GPU tile uploads' },
  gpuAutoBudget: { default: true, description: '6.6: Scale unified GPU cache budget above the 8 GB deviceMemory browser cap on capable adapters (steps back on OOM)' },
  deferredFlatten: { default: true, description: 'N11: Return synchronously from Flatten and Merge Visible on large tiled documents, composing visible bands first and streaming the rest' },
  gpuDirectCanvas: { default: true, description: '8.1: Hand the GPU engine worker a direct OffscreenCanvas via transferControlToOffscreen() instead of transferring ImageBitmaps each frame' },
  gpuTransformBox: { default: true, description: '8.3: Render the transform bounding box and handles inside the GPU engine pass so box and layers never separate' },
  contentCache: { default: true, description: 'N2: Fingerprint scene nodes by content and keep up to 2 older cached pictures per layer for undo/hide/show reuse' },
  stackSections: { default: true, description: 'N3: Cut large layer stacks into ~64-layer sections (A + B*below or cumulative snapshot) cached per tile by reaching-layer fingerprint' },
  warmSelectedSections: { default: true, description: 'N4: Pre-warm Under/Moved/Over sections 150ms after selection settles while engine is idle' },
  effectsFollowRelease: { default: true, description: 'N5: Reuse shifted cached groups and effects on pure whole-pixel moves after drag release; settle scaled/rotated effects progressively' },
  viewTileRing: { default: true, description: 'N14.1: Pre-render one ring of view tiles outside the viewport in idle time so panning has no gaps' },
  viewTilesAnyOffset: { default: true, description: 'Allow ViewTilePool to present cached view tiles at arbitrary fractional pan offsets using sub-pixel bilinear sampling' },
  frameBudget: { default: true, description: 'Per-frame time budget (8ms moving, 12ms still) and progressive tile-by-tile settling (3.1, 3.2)' },
  gpuNodeMb: { default: 0, description: 'GPU node texture budget in MB (0: 25% of memory budget)' },
  gpuEngine: { default: true, description: 'View composed by the GPU render graph in a worker' },
  engineAlways: { default: true, description: 'The GPU engine composes every interactive frame, whatever its size (off: engineMinCost and engineMinDocMP decide)' },
  gpuEngineMinLayers: { default: 1024, description: 'Smallest layer count the GPU engine composes when admitByCost is off' },
  admitByCost: { default: true, description: 'Choose the view path by the layer pixels a frame moves, not by layer count' },
  workerMinCost: { default: 24, description: 'Layer-megapixels per frame at which the view worker takes over' },
  workerMinDocMP: { default: 8, description: 'Smallest document (MP) the view worker composes' },
  engineMinCost: { default: 64, description: 'Layer-megapixels per frame at which the GPU engine takes over' },
  engineMinDocMP: { default: 16, description: 'Smallest document (MP) the GPU engine composes' },
  groupFxCache: { default: true, description: 'Cache document-resolution group effects across camera changes' },
  tilePyramid: { default: true, description: 'Document-space tiled view pyramid' },
  viewWorkers: { default: 0, description: 'View worker count (0: automatic, 1: serial)' },
  viewWorkerTiles: { default: true, description: 'Send immutable tiles to CPU view workers without materializing whole layers' },
  histBudget: { default: true, description: 'Bound history memory' },
  memMb: { default: 0, description: 'Memory budget in MB (0: automatic)' },
  wasmStore: { default: true, description: 'Tile warm and cold tiers in the WASM store (worker + OPFS) instead of deflate + scratch.worker; falls back to them when the store cannot start' },
  wasmScratchMb: { default: 2048, description: 'Scratch limit for the WASM tile store, in MB' },
  decodeToStore: { default: true, description: 'Tiles that only exist compressed are decoded straight into the WASM store when the GPU engine needs them, without passing through a bitmap (needs wasmStore)' },
  wasmPaint: { default: true, description: 'Commit a brush or eraser stroke as a coverage mask into the WASM tile store instead of a canvas (needs wasmStore)' },
  wasmRegions: { default: true, description: 'Bounded Rust region filters in the tile-store worker (needs wasmStore)' },
  tileFilterWorkers: { default: true, description: 'Run bounded tile filter blocks in parallel workers (experimental; parity and speed gates required)' },
  tileFilters: { default: true, description: 'Run halo filters on tiled layers one tile at a time, without a layer-sized canvas (always on above 16384 px)' },
  tileClip: { default: true, description: 'Clip painting to the selection through mask tiles instead of a layer-sized mask canvas (always on above 16384 px)' },
  regionRetouch: { default: true, description: 'Retouch tools work on a growing region instead of a whole-layer canvas (always on above 16384 px)' },
  tileFlood: { default: true, description: 'Bucket, magic eraser and magic wand flood the tiles instead of a whole-layer canvas (always on above 16384 px)' },
  tileObjectSource: { default: true, description: 'Object Selection and Subject use bounded model inputs and tiled masks (always on above 16384 px)' },
  tileCopyMerged: { default: true, description: 'Copy Merged composes only the selected region (always on above 16384 px)' },
  parallelFlatten: { default: true, description: 'Merge Visible and Flatten compose their bands in region workers at once (M6)' },
  flattenWorkers: { default: 0, description: 'Region workers for parallelFlatten (0: hardware threads - 1, at most 4)' },
  pixelZoom: { default: false, description: 'Above 100% the GPU view shows each document pixel as a square (off: smoothed, as the CPU view draws it)' },
  crispText: { default: true, description: 'The GPU view draws text layers at screen resolution, as Photoshop does, instead of resampling their document-size raster' },
  boundedLayerStyles: { default: true, description: 'Render styled tiled layers from bounded bands (always on above 16384 px)' },
  boundedStyleMinMp: { default: 16, description: 'Smallest tiled layer (MP) whose style boundedLayerStyles renders from crops; smaller ones render whole once and every band reuses it' },
  wasmGpuEngine: { default: true, description: 'GPU engine hosted by the tile-store worker, with direct WASM uploads (needs wasmStore and gpuEngine)' },
  gpuDamage: { default: true, description: 'GPU compositor keeps its last frame and redraws only the area the scene changed' },
  leafPatch: { default: true, description: 'GPU graph: a styled layer that only moved shows the node it has, and a brush dab on one redoes the effects around the dab (and damages that much) instead of the whole layer' },
  groupPrefix: { default: true, description: 'GPU graph: when most of a group node is redrawn because one member changes (a layer as large as the group dragged or painted), the members below it are composed once and kept, and the next frames start from that picture' },
  gpuScratchPool: { default: true, description: 'GPU compositor keeps its frame-sized work textures from one frame to the next (256 MB at most) instead of creating and destroying them every frame' },
  gpuTimestamps: { default: false, description: 'Time each engine frame on the GPU with timestamp queries, in the trace (profiling: the frame waits for its own readback)' },
  gpuDecodeWorkers: { default: 4, description: 'Helper workers that unpack tiles for the GPU engine ahead of their upload (0: the engine worker unpacks them itself)' },
  gpuPrefetchReads: { default: true, description: 'Read a batch of missing tiles ahead of their ordered GPU uploads (off: one tile at a time)' },
  engineExport: { default: false, description: 'Export a flattened file from the GPU engine and refuse what it cannot draw, instead of composing bands on the CPU (needs gpu-view-diff-regression green at 1, 0.5 and 0.25 first)' },
  enginePipeline: { default: true, description: 'Stage the next engine frame while one renders (at most one in flight, one ready)' },
  redrawOverlay: { default: false, description: 'View › Show Redraw Regions: box every area redrawn on screen, coloured by route (green GPU engine, yellow worker, magenta main thread)' },
  devTools: { default: true, description: 'Show the developer buttons (CPU profile, Mark, Record trace) in the status bar' },
  traceScreen: { default: false, description: 'While a trace records, save a thumbnail of what the view shows each time it changes (off by default to keep traces lightweight)' },
  dragFrameCheck: { default: true, description: 'N1: Sample mid-drag frames while tracing and verify them against exact draggedDoc() after release' },
  cheapTraceScreen: { default: true, description: 'Trace thumbnails at two samples a second, compared on a 16x16 grid and encoded in a worker (off: a JPEG of every frame on the main thread)' },
  traceUserTiming: { default: false, description: 'Mirror trace spans into browser performance.measure() User Timing (off: avoids per-span structured clone & memory retention during tracing)' },
  revFrames: { default: true, description: 'Per-layer revisions (core/revisions.ts): damage, plan and the GPU engine key and snapshot reuse what did not change instead of walking every layer each frame' },
  revCheck: { default: false, description: 'Debug: with revFrames, also rebuild every reused damage snapshot the old way and log any difference to the console' },
  incrementalScene: { default: true, description: 'GPU engine worker: graph.scene reuses the node of a layer whose object, surfaces and versions did not change, and skips the scene GC when nothing was replaced' },
  narrowReads: { default: true, description: 'Part 1.1-1.3: commands declare narrow pixel reads, GPU frames request only visible tiles, and engine staging skips awaiting hidden tiles' },
  cheapHistory: { default: true, description: 'Part 1.4: ref-count history by surface version in idle slices, reuse unchanged layer records, use docToken for revision()' },
  oneRepaint: { default: true, description: 'Part 1.5: coalesce store.emit() UI updates and refresh(false) into one animation frame (canvas first)' },
  lazyCrispText: { default: true, description: 'Part 1.6: skip off-screen crisp text, defer crisp re-render 100 ms after pan/zoom at 4 ms/frame, pan in whole pixels' },
  tileMinis: { default: true, description: 'Part 2: store m4/m16 tile miniatures in slab-allocated JS buffers, sub-allocate GPU atlas pages for minis, and build previews from minis' },
  tileReadiness: { default: true, description: 'Part 3: never block frames on missing tiles; keep previous 256 px screen cells until inputs are ready and load missing tiles in one prioritized queue' },
  kernelPool: { default: true, description: 'Part 4: run tile pixel kernels in parallel Rust/WASM SIMD workers away from the main thread' },
  deferredTiles: { default: true, description: 'Part 5: commands install lightweight TileRecipe surfaces synchronously and compute tiles on demand / in idle slices' },
  gpuRecipes: { default: true, description: 'Part 6.1: GPU compositor previews deferred tile recipes from the pre-command source surface until real tiles finish' },
  gpuBlurRecipes: { default: true, description: 'N12: Preview Gaussian/Box/Motion Blur, Unsharp Mask and High Pass on the GPU at <= 1/4 zoom while tiles compute' },
  mixedRoute: { default: true, description: 'Part 6.2: draw masked pass-through groups and masked filter previews on the GPU instead of falling back to CPU for the whole document' },
  viewTiles: { default: true, description: 'Part 7: cache flattened 256 px document-aligned view tiles per zoom step, index layers per 256 px cell, and cache last 2 undo view states' },
  sectionCache: { default: true, description: 'Part 8.1-8.2: cache Under / Moved / Over (A + B*below) sections for constant-cost dragging, opacity, and transform' },
  strokeSections: { default: true, description: 'Cache Under / StrokeLayer / Over (A + B*below) sections during live GPU brush strokes so each dab renders in ~3 passes instead of the full stack' },
  batchNodePlace: { default: true, description: 'Coalesce consecutive hardware-blended cached NodeImage placements (below/body/above and adjacent styled leaves) into a single WebGPU render pass' },
  instantInputDispatch: { default: true, description: 'Dispatch interactive GPU frames, overlay redraws, and wheel pan via microtask when the engine is idle instead of waiting for requestAnimationFrame (saves 1-2 frames of input latency)' },
  strokeShader: { default: true, description: 'Part 8.3: GPU live stroke coverage texture and shader instead of per-tile canvas/bitmap uploads' },
  dabKernel: { default: true, description: 'Part 8.4: Rust SIMD dab accumulation kernel in a dedicated brush worker, using every pen sample without the 6 ms cut' },
  layerDrag: { default: true, description: 'Part 8.5: O(1) LayerIndex and matrix-only multi-layer drag sessions without per-move layer writes or emits' },
  layerMarquee: { default: true, description: 'Part 8.6: Move tool Alt+drag selects only layers completely inside the box; plain empty-canvas drag selects touched layers' },
  effectsLater: { default: true, description: 'Part 9: show existing/nearest effect nodes immediately, cap effect rebuilds at 16 MP/frame, never block interactive frames on exactGroupBoxes, and adopt CPU style results per frame' },
  memoryLedger: { default: true, description: 'Part 10: unified memory ledger with priority eviction, running tileStats counters, tile buffer pool, and planar/sparse Rust tile packing' },
  // Off until every reader takes tiles: with it on, cel shading, flood fill,
  // most filters and group masks refused any selection, on any document.
  tileSelections: { default: false, description: 'Part 11.1: keep selections as tiles whenever tiled surfaces are on' },
  backgroundIo: { default: true, description: 'Part 11.2-11.3: share TiledSurface on clipboard copy/paste, async PNG clipboard promise (skipped >100 MP), and atomic idle recovery autosave' },
  changedLayers: { default: true, description: 'Part 11.4-11.5: track changed layer IDs for incremental updates and yield in 4 ms MessageChannel slices' },
  historyStates: { default: 100, description: 'Maximum history states' },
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
  try { localStorage.setItem('lossy-layers.flags', JSON.stringify(values)); sessionFlags = null; parsed = null; }
  catch { sessionFlags = { ...values }; }
}
export function storedFlags(): Record<string, boolean | number> {
  return { ...stored() };
}

// flag() runs per layer per frame, and localStorage.getItem alone costs about
// a microsecond, so the parsed values are kept until the key is written. The
// gate scripts write the key directly, in the middle of a run, so every write
// to it in this page invalidates the cache, and another tab's through `storage`.
const FLAGS_KEY = 'lossy-layers.flags';
// Reading the `localStorage` getter throws SecurityError in an opaque origin
// (the Artifact sandbox), so even the probe goes inside a try.
const noStorage = ((): boolean => { try { return typeof localStorage === 'undefined'; } catch { return true; } })();
let parsed: Record<string, boolean | number> | null = null;
if (!noStorage) {
  const proto = Storage.prototype, setItem = proto.setItem, removeItem = proto.removeItem, clear = proto.clear;
  proto.setItem = function (this: Storage, key: string, value: string) { if (key === FLAGS_KEY) parsed = null; return setItem.call(this, key, value); };
  proto.removeItem = function (this: Storage, key: string) { if (key === FLAGS_KEY) parsed = null; return removeItem.call(this, key); };
  proto.clear = function (this: Storage) { parsed = null; return clear.call(this); };
  globalThis.addEventListener?.('storage', (e: StorageEvent) => { if (e.key === FLAGS_KEY || e.key === null) parsed = null; });
}
function stored(): Record<string, boolean | number> {
  if (sessionFlags) return sessionFlags;
  if (parsed) return parsed;
  if (noStorage) return {};
  try {
    const v: unknown = JSON.parse(localStorage.getItem(FLAGS_KEY) ?? '{}');
    parsed = v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, boolean | number> : {};
  } catch { return {}; }
  return parsed;
}

let perfSearch: string | undefined, perfTokens = new Map<string, unknown>();
/** A worker's address never changes, and asking for it was half of what a flag costs: a frame reads tens of thousands. */
const fixedAddress = typeof document === 'undefined';
let addressRead = false;
function perfOverrides(): Map<string, unknown> {
  if (fixedAddress && addressRead) return perfTokens;
  addressRead = true;
  const search = globalThis.location?.search ?? '';
  if (search === perfSearch) return perfTokens;
  perfSearch = search; perfTokens = new Map();
  for (const token of new URLSearchParams(search).get('perf')?.split(',') ?? []) {
    const eq = token.indexOf('=');
    if (eq > 0) perfTokens.set(token.slice(0, eq), Number(token.slice(eq + 1)));
    else if (token.startsWith('-')) perfTokens.set(token.slice(1), false);
    else if (token) perfTokens.set(token, true);
  }
  return perfTokens;
}

function value(name: string): unknown {
  const overrides = perfOverrides();
  if (overrides.has(name)) return overrides.get(name);
  return stored()[name] ?? flagRegistry[name]?.default;
}
// Opaque Artifact sandboxes reject module workers, including blob workers.
// Keep the browser encoder/raster model available even with saved experimental preferences.
const workerFeatures = new Set(['tileFilterWorkers','wasmCodec','streamEncode','filterWorkers','styleWorkers','tiles','lazyOpen','scratchDisk','wasmStore','wasmPaint','wasmRegions','wasmGpuEngine']);
/** A worker's flags, looked up once each: they change only by replacing the whole set (`sessionFlags`). */
let workerFrom: unknown; const workerKnown = new Map<string, boolean>();
export function flag(name: string): boolean {
  if (!fixedAddress) return flagNow(name);
  const from = sessionFlags ?? parsed;
  if (from !== workerFrom) { workerKnown.clear(); workerFrom = from; }
  let known = workerKnown.get(name);
  if (known === undefined) workerKnown.set(name, known = flagNow(name));
  return known;
}
function flagNow(name: string): boolean {
  if (globalThis.origin === 'null' && workerFeatures.has(name)) return false;
  return value(name) === true;
}
export function flagNumber(name: string, def: number): number {
  const v = value(name);
  return typeof v === 'number' && Number.isFinite(v) ? v : def;
}

let allKept: { source: unknown; search: string; values: Record<string, boolean | number> } | null = null;
/** Every flag's current value, in one object that stays the same object until a flag changes. */
export function allFlags(): Record<string, boolean | number> {
  const source = stored(), search = globalThis.location?.search ?? '';
  if (allKept && allKept.source === source && allKept.search === search) return allKept.values;
  const values = Object.fromEntries(Object.keys(flagRegistry).map(name => [name, typeof flagRegistry[name]!.default === 'number' ? flagNumber(name, Number(flagRegistry[name]!.default)) : flag(name)]));
  allKept = { source, search, values };
  return values;
}
