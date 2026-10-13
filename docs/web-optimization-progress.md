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

## Integration validation and remaining roadmap

This branch is NOT a completed implementation of the entire plan.

Validated:
- TypeScript and production build, including standalone HTML and Artifact fragment.
- Existing composite-diff: all 80 settled steps match db0b7a6 with defaults, and with all F1 flags enabled after the small-buffer raster fallback.
- Existing adjustment, layers, raster tools, viewport, transform, transform-app, tool-options, magnetic-lasso, annotations, annotations-app, selection UI suites pass.
- Project codec round trip: every surface byte-exact, dedup and corruption refusal pass after pool refactor.
- New performance regression: off-origin masked/clipped group damage, screen composition at 100 percent and exposed pan strips, sparse growth, memory quota, WebGL shaders, concurrent encode leases.
- New cells regression: 1-pass and 3-pass cells byte-exact to full JPEG; low-budget background processing quiesces without eviction livelock; purge releases cell memory.
- New WASM regression: JPEG, WebP and repost real worker encode/decode, transferred input buffer detached, real encoded files decode, multipass pipeline.
- New built WASM regression: generated standalone HTML starts and JPEG/WebP workers run with connect-src none.

Known differences and limits:
- Sparse fractional dabs on large backing stores differ by up to 4/255 in tested channels (software renderer), up to 1/255 in tested GPU cases. Regression explicitly permits 4/255 for this case. Sparse flag stays OFF. Small canvases use the original full buffer to avoid backing-size raster rounding and disproportionate bookkeeping.
- WebGL shader comparison permits 1/255 rounding. Unsupported blends, clipped adjustment overlays and native CSS adjustment use the CPU fallback.
- F2 still produces the document-sized oracle composite on each edited frame for legacy consumers. Clean and cell displays are screen-sized, but end-to-end edit cost is NOT yet independent of document pixels.
- Cell file-size work is deferred only with fullEncodeIdle; fullEncodeIdle OFF retains immediate full encoding.
- No large-document performance measurements were run; correctness checks are not a scaling claim.

Pre-existing test failures reproduced on a detached db0b7a6 checkout served on port 5174:
- camera-regression: Canceled Move changed geometry.
- object-selection-regression: soft edge preserved, unrelated object excluded: unrelated object included.

Remaining tasks:
| Task | Status |
| --- | --- |
| F0.1-F0.3 | Implemented; canvas estimates plus mip/cell bitmap counters |
| F1.1-F1.7 | Implemented; sparse raster rounding remains experimental |
| F1.8 | Implemented supported shaders with CPU fallbacks; native CSS levels shader remains |
| F1.9 | Implemented guarded idle crop and thumbnails |
| F2.1 | Screen display and pan strips implemented; document-sized oracle still generated |
| F2.2 | Implemented async mips, budget, purge and redraw invalidation |
| F2.3 | Separate screen prefix cache ownership; integer-pan reuse on output |
| F2.4 | Implemented preview cells, locality gate, invalidation, scheduling, budget, screen display |
| F3.1 | Implemented shared inline transfer-only pool |
| F3.2 | Implemented JPEG/WebP/repost workers; true no-trellis option absent from current binding |
| F3.3 | NOT IMPLEMENTED: needs a streaming scanline encoder binding, not jsquash's full-image API |
| F3.4 | NOT IMPLEMENTED: band compositor and export/flatten/thumbnail integration |
| F3.5 | NOT IMPLEMENTED: pure filter kernels and tile/halo worker integration |
| F4.1 | NOT IMPLEMENTED: sparse COW TiledSurface |
| F4.2 | NOT IMPLEMENTED: layer/store materialization bridge |
| F4.3 | NOT IMPLEMENTED: tile-native compositor/brush/history/damage |
| F4.4 | NOT IMPLEMENTED: residency, pinning, compression and OPFS scratch |
| F4.5 | NOT IMPLEMENTED: lazy pack-backed open |
| F4.6 | NOT IMPLEMENTED: incremental save and compaction |
| F5 | NOT IMPLEMENTED: WebGPU compositor, pages, planner, device recovery |
| F6 | NOT IMPLEMENTED: performance preferences, purge menu, status diagnostics |

User files docs/web-optimization-plan.md, .freebuff and zz-donut.png are excluded from commits. No push or merge performed.

## F3.3 native streaming continuation
Added reproducible libjpeg-turbo 3.0.4 scanline WASM binding, inline stream worker and bounded band feeder. JPEG baseline 4:2:0 uses standard quantization without trellis; subsequent generations decode/reencode scanline by scanline. streamEncode OFF gates export. PASS real worker width 17000, one/three generations and decoded dimensions. No full RGBA export allocation; JPEG format remains limited to 65500 per dimension. Toolchain is local .perf-build (ignored), generated module and licenses are tracked.

## F3.4 band composition
Compositor exposes exact compositeBand, bounded readBand (columns <=8192), compositeBanded for existing flatten/merge commands, histogram accumulation and screen-sized project thumbnails. bandCompose OFF gates command/thumbnail integration; streamEncode uses bands for export and idle size. PASS initial band comparison and wide native JPEG. Styled groups retain the existing whole-group style renderer for exact effect anchoring; the layer-canvas compatibility path still limits final flattened raster dimensions.

## F3.5 pure filter workers
Added explicit pure filter declarations, inline generic-pool filter worker, 512px jobs with declared edge-clamped halo and transferred RGBA buffers, selection-aware mixing. Dialog preview/apply and Last Filter use asynchronous runner with stale-result guards. Position-dependent/random/plugin filters retain main-thread fallback. filterWorkers OFF. Pixel/halo regression added.

## F4.1 sparse COW surfaces
TiledSurface has immutable content IDs, sparse map clone, logical metadata, bounded draw/materialize, async readiness, and synchronous installation of pending tile identities before bitmap completion. Partial commits snapshot only intersecting input tiles before yielding and preserve untouched tile content. Residency foundation uses the existing exact project tile codec. Hot writes do not read pixels on the main thread.

## F4.2 model bridge
Layer surfaces/maskSurfaces, accessor-preserving snapshots, Store COW map clones and declared-area materialization commits are integrated behind tiles. Empty paint surfaces grow logically without pixels, settle/uncrop bypass tiled layers. Commands and legacy tool input preflight asynchronous tile readiness. Layer thumbnails and compositor metadata use logical raster identities to avoid materializing all layers. Existing raster tool paths remain compatibility fallbacks.

## F4.3 hot paths
Compositor draws unmasked/unstyled surfaces tile-native and compares tile IDs when damage records are discontinuous. Native large brush/eraser commits sparse stroke tiles with blending/opacity; selection/alpha-lock paths keep compatibility materialization. Duplicate uses shared tile contents; History retains per-tile refcounts and charges only IDs absent from the live document. PASS exact low-alpha COW/one-tile history/undo regression plus layers, adjustments and raster-tools suites with tiles ON. Pending legacy raster copies remain immediately readable; commands return their actual asynchronous completion.

## F4.4 residency and scratch
Weak tile registry, second-chance clock, current-frame/pin exclusion, hot-to-warm exact project codec compression, clean pack eviction, dynamic hot/warm budgets and weak materialization caches. Optional inline OPFS worker holds per-session navigator lock, cleans stale sessions, appends aligned extents, coalesces free extents, validates size and CRC after writes, verifies reads; failed writes retain warm memory and disable scratch with one warning. Scratch absence keeps memory tiers operational. Tests follow with lazy pack and residency integration.

## F4.5 lazy packed opening
Manifest entries become shared packed Tile identities without decoding; chunk lengths are read only on first access. Source objects can be rebound after file replacement. Tiled surface dimension checks avoid raster allocation limits while retaining manifest validation. PASS visible-only load, low-alpha exact decode and source rebinding in tiled-project-regression.

## F4.6 incremental packs
Tile IDs deduplicate unchanged contents, existing pack bytes/offsets are retained, changed tiles plus a new manifest/footer append. FileSystemAccess saves seek/write only the appended suffix with size/footer identity checks, then refresh getFile and rebind sources. Garbage larger than live data and >=64MB triggers compaction after preserving every old pack tile (including history-only references) in warm memory. Regression exercises append, rebinding, compaction and old readers.

## F5 WebGPU continuation
Added LRU texture-array pages keyed by immutable tile ID and protected visible-page set, budget bounded capacity, per-cell float accumulators and reusable transient textures, WGSL all 17 blend modes including HSL, masks, clipping, pass-through/isolated groups, six color-adjustment shader families. Direct WebGPU display keeps tool hit testing on the logical canvas; readBand can accelerate supported exports via mapped cell buffers. Device loss discards GPU caches and reinitializes. Unsupported styles/native CSS adjustment and over-budget visible page sets explicitly fall back to Canvas2D. PASS actual WebGPU comparison: all 17 blends max delta 0-1/255; group/clip/mask max1; six adjustment families max0-1.

## F6 preferences purge diagnostics
Edit > Preferences > Performance persists memory/history/effect budgets, GPU and scratch choice plus advanced registry flags. Scratch controls probe real worker availability and explain sandbox fallback. Edit > Purge offers Undo, Clipboard, Histories, Effects, Mips, Crunch Cells and All; history purge preserves document version. Trace status/counters display all memory categories, tile tiers, scratch bytes and GPU pages. PASS real dialog persistence and purge regression; build PASS.
