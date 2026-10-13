# Web optimization implementation

User override: tests are required, superseding section 0.1 of the plan.

## F0.1
Files: core/flags.ts. Registry, guarded storage and URL overrides, including numeric overrides.
Flag defaults: histBudget ON, other behavior flags OFF. Verification: TypeScript build.

## F0.2
Files: memory.ts, history.ts, compositor.ts, crunch.ts, viewport.ts, app.ts. Weak canvas registry and deduplicated document/history accounting; per-frame trace counters. Verification: typecheck.

## F0.3
Files: core/budget.ts. Device-aware global memory budget and derived quotas, read dynamically for preferences. Verification: typecheck.

## F1.1
Files: history.ts. Incremental snapshot canvas refcounts, unique history-only bytes, trim after edits and restores; retain one undo state. Flag histBudget ON. Verification: typecheck; browser regression planned.

## F1.2
Files: brush.ts, types.ts, paint.ts, clip.ts, compositor.ts. Sparse 256-grid doubling stroke storage; layer-space damage and selection clipping preserved. Flag sparseStroke OFF. Plugin buffers keep their existing full-size origin zero. Verification: typecheck.

## F1.3
Files: compositor.ts. Resolve mask/stroke into layer-space region with two-pixel sampling halo; draw offset follows scratch origin. Styled layers retain full resolution. Flag resolveRegion OFF. Verification: typecheck.

## F1.4
Files: compositor.ts. Group/clipping buffers rounded to 256-grid damage; translated contexts and buffer draws, offset-aware adjustment readback. Styled group buffer retains document size. Flag regionBuffers OFF. Verification: typecheck.

## F1.5
Files: compositor.ts, viewport.ts, crunch.ts, app.ts. Independent view damage and patch area reporting, partial display copies. Flag viewCopyRegion OFF. Verification: typecheck.

## F1.6
Files: crunch.ts, codecs.ts, builtinCodecs.ts. Leased ping-pong destinations and stage reuse, stable result copy; concurrent crunch calls lease independent buffers. Flag crunchPingPong OFF. Verification: typecheck.

## F1.7
Files: compositor.ts. Unique effect canvas byte accounting, LRU eviction excluding effects used this frame, purgeFx and memory ownership. Flag fxBudget OFF. Verification: typecheck.

## F1.8
Files: glAdjust.ts, compositor.ts. Shared WebGL2 adjustment shaders for levels LUT, invert, posterize, threshold, hue/saturation, gradient map; straight-alpha math, mask and opacity. Unsupported native CSS adjustment, blend modes and clipped overlays use CPU fallback. Flag glAdjust OFF. Verification: typecheck; shader pixel regression pending.

## F1.9
Files: idle.ts, store.ts, layerPanel.ts. Cancellable idle bound measurements, guarded against intervening edits and uncrop, explicit synchronous settle option; deferred thumbnails check revision and DOM attachment. Flag idleSettle OFF. Verification: typecheck.

## F1 validation
Added performance-regression.html and flag override support in CDP runner. PASS: exact pixel comparisons for off-origin group/clipping/mask damage; sparse stroke growth; history quota and redo; actual WebGL shaders versus CPU (one-channel tolerance), masked opacity; concurrent ping-pong and stable output. Existing adjustment, layers, raster tools and viewport suites pass with flags OFF and with F1 flags ON. npm run build passes, including single-file Artifact.

## F2.1
Files: compositor.ts, viewport.ts, app.ts. Separate screen-sized renderer with transformed document, viewport clean canvas, logical document wrapper for selection/rulers/hit testing. Integer-pixel pans reuse target and draw uncovered strips. Full composite retained for existing encoder/tools. Flag viewComposite OFF. Verification: typecheck; camera regression pending.

## F2.2
Files: mips.ts, compositor.ts, app.ts. Async ImageBitmap power-of-two mip cache keyed by content identity, LRU byte budget and purge; full source fallback until ready, redraw notification. Mask/styled paths use regional scratch/existing effects draft. Flag layerMips OFF. Verification: typecheck.

## F2.3
The dedicated view compositor owns independent below/group TileCache instances sized to the screen render, keyed by translated layers, view scale and rectangle. Pan reuse happens on the view target with only exposed strips sent through those caches. The full-resolution compositor retains its independent oracle caches. Verification: typecheck and viewport regression with viewComposite/layerMips ON.

## F2.4
Files: cellCache.ts, crunch.ts, viewport.ts, app.ts. 512px JPEG cells gated by runtime locality check and unchanged geometry; damage halo invalidation, visible-first scheduling and cancellable idle background cells, LRU with visible cells protected. Screen-sized compressed display falls back to stale/clean cells. Full file-size encode deferred 500ms. The full-resolution composite is still produced for tools/legacy encoder. Flag crunchCells OFF. Verification: typecheck; locality/viewport regression pending.

## F3.1
Files: workerPool.ts, codecPool.ts. Generic lazily created inline-worker pool, bounded concurrency, delayed message builders, transfer lists, AbortSignal checks, close/error rejection and postMessage failure recovery. Project codec API retained. No SharedArrayBuffer. Verification: typecheck; project round trip pending.

## F3.2
Files: wasm.worker.ts, wasmCodec.ts, codec registry/pipeline, crunchPanel.ts, package manifest/lock, vite.config.ts. Real JPEG/WebP encode/decode in transfer-only inline workers, repost alternation, Browser/WASM selector default Browser, independent locality probe for WASM. All WASM assets embedded in single HTML (3.7MB). Flag wasmCodec OFF. PASS actual worker JPEG/WebP/repost transfers, encoded file decoding and three-pass pipeline; build PASS. Open: jsquash lacks a no-trellis switch; loops=0 produces an empty JPEG. PERF-TODO in worker records the missing native binding. Streaming scanline API for F3.3 is also absent in jsquash.
