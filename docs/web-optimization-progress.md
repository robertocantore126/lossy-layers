# Web optimization implementation

Completed implementation of F0-F6 on branch `perf/web-engine`. User instruction requires tests and overrides the plan's no-test rule. All optimization flags are ON by default (2026-10-13) except `gpuCompose`, which showed displaced cells after zooming on a real document (not reproduced by tests); disable individually in Preferences > Performance or with `?perf=-name`. Browser encoding remains the default. No merge or push.

## Task map

| Task | Implemented behavior | Main files / flags |
| --- | --- | --- |
| F0.1 | Registry, guarded storage, numeric and URL overrides | core/flags.ts |
| F0.2 | Weak canvas ownership, unique history/tile counts, bitmap/GPU/scratch counters | core/memory.ts, tiles/residency.ts |
| F0.3 | Device-aware memory budget and derived quotas | core/budget.ts |
| F1.1 | Byte/state history budget, COW references, trim and redo accounting | core/history.ts; histBudget ON |
| F1.2 | Sparse 256-grid growing stroke buffer with origin-aware damage | brush.ts; sparseStroke |
| F1.3 | Regional mask/live-stroke resolve and sampling halo | compositor.ts; resolveRegion |
| F1.4 | Regional group/clipping buffers and translated contexts | compositor.ts; regionBuffers |
| F1.5 | Independent view damage and partial clean/compressed copies | viewport.ts, crunch.ts; viewCopyRegion |
| F1.6 | Leased ping-pong/stage buffers, stable result ownership | crunch.ts; crunchPingPong |
| F1.7 | Effect LRU, current-frame protection and purge | compositor.ts; fxBudget |
| F1.8 | Seven per-pixel adjustment shader families, including native CSS levels, guarded CPU fallback | glAdjust.ts; glAdjust |
| F1.9 | Guarded idle settle and thumbnail work | idle.ts, store.ts, layerPanel.ts; idleSettle |
| F2.1 | Screen-resolution composition, transformed damage, integer-pan exposed strips | compositor.ts, viewport.ts; viewComposite |
| F2.2 | Async power-of-two layer mips, content keys, budget and purge | core/mips.ts; layerMips |
| F2.3 | Screen renderer owns separate below/group prefix caches | compositor.ts |
| F2.4 | JPEG locality probe, halo damage, visible-first cancellable cells, LRU, idle full size | pipeline/cellCache.ts; crunchCells, fullEncodeIdle |
| F3.1 | Lazy bounded inline transfer-only pool, errors/abort/close | core/workerPool.ts |
| F3.2 | JPEG/WebP/repost WASM, Browser/WASM choice, codec/mode-specific locality | wasm.worker.ts, wasmCodec.ts; wasmCodec |
| F3.3 | Native libjpeg-turbo streaming scanlines and repeated-generation transcoding; bounded RGBA bands | stream.worker.ts, streamEncode.ts; streamEncode |
| F3.4 | compositeBand/readBand, bounded tiled flatten/merge, histogram and project thumbnail | compositor.ts, commands/builtin.ts; bandCompose |
| F3.5 | Explicit pure filters, 512px worker jobs with halo, stale async preview/apply guards | filters/run.ts, filter.worker.ts; filterWorkers |
| F4.1 | Sparse immutable tile IDs, Map COW, regional commits, worker solid/empty classification | core/tiles/surface.ts; tiles |
| F4.2 | Canvas/mask accessor bridge, descriptor snapshots, preflight readiness/pins and compatibility commit | core/tiles/layer.ts, store.ts; tiles |
| F4.3 | Tile-native display/damage/large brush+eraser, transform metadata, shared duplicate and history IDs | compositor.ts, tools/paint.ts, transform.ts, history.ts; tiles |
| F4.4 | Weak clock residency, pin/frame exclusion, exact warm compression, clean pack eviction, CRC OPFS extents/session cleanup | tiles/residency.ts, scratch.worker.ts; scratchDisk |
| F4.5 | Manifest-backed lazy tiles, thumbnail first, visible loading and File source rebinding | io/lossyFile.ts; tiles, lazyOpen |
| F4.6 | ID dedup, appended changed chunks/manifest/footer, physical suffix writes, 64MB garbage compaction with old reader preservation | io/lossyFile.ts, fileAccess.ts; tiles |
| F5 | LRU texture array, all 17 blends, masks/clipping/groups/fill/seven adjustments, float cells, direct display/readback, loss recovery | gpu/pages.ts, compositor.ts, blend.wgsl; gpuCompose |
| F6 | Persistent Performance preferences, scratch capability probe, seven Purge commands, trace memory/tier diagnostics | ui/performance.ts, commands/builtin.ts, trace.ts |

## Integration details

JPEG Baseline uses libjpeg-turbo 3.0.4 with standard quantization, 4:2:0 and no trellis. MozJPEG/trellis is a separate mode. The generated single-file WASM module and licenses are tracked; `scripts/build-stream-jpeg.ps1` reproduces it with the pinned source and Emscripten 6.0.12. Downloaded compiler/source cache lives in ignored `.perf-build/`.

Tiled interactive rendering uses metadata-only damage and region sources rather than constructing the document-sized oracle. JPEG preview cells retain screen-scaled bitmaps after encoding, and physical tile readiness does not invalidate logical JPEG content. A procedural opaque background does not allocate all document pixels. Raw legacy canvas writes are tracked and flushed before snapshots/serialization; ordinary declared tool damage still commits just its changed region. Materialized rasters use weak cache ownership and memory accounting.

Packed writes refresh and rebind File sources after saving. Compaction/nonappend rewrites first preserve every pack-backed tile, including references held only by undo. Context reconstruction supports saving after history restoration. Uniform implicit fill tiles reuse stable identities across saves.

Artifact output is one HTML file with inline workers/WASM and no SharedArrayBuffer. Opaque sandbox origins reject module/blob workers: worker-dependent experimental flags are disabled there, browser encoding/raster editing remain available, and unavailable storage is handled. The ordinary standalone HTML supports inline WASM workers with network connections blocked.

## Final validation

Actual headless Chromium regression pages, not just source review:

- `npm run build`: PASS, TypeScript and Vite single-file build. `dist/index.html` approximately 5.23 MB; `dist/artifact.html` approximately 5.11 MiB.
- `npm test`: PASS, 11 existing editor suites covering adjustments, layers/locks, raster tools, viewport, transforms, tool options, magnetic lasso, annotations and selection UI.
- `npm run test:perf`: PASS, 13 suites covering regional pixels, sparse strokes, cells, WASM, streaming, pure filter halos, COW/history, lazy/incremental packs/compaction, residency/pins, actual OPFS, preferences/purge, large App and standalone/sandbox output.
- `npm run test:gpu`: PASS on the available WebGPU device. All 17 blends max channel delta 0-1/255; groups/clips/masks max 1; seven adjustments max 0-2; multiple cells, procedural fill and actual device.destroy recovery pass.
- Six existing integration suites PASS with all optimization flags enabled: adjustments, layers, raster tools, viewport, transforms and App transforms. This invocation uses headless Canvas2D fallback; WebGPU execution is tested separately above.
- Project-file regression PASS both default and `tiles,lazyOpen`: eight layers byte-exact, low-alpha preservation, tile-derived bounds, repeated style metadata, dedup, legacy format and corruption refusal.
- Baseline/candidate settled composite comparison: all 80 steps match, both defaults and F1 flags. Baseline is detached db0b7a6 at port 5174.
- Native streaming JPEG PASS at width 17000 with one/three generations and exact compositor bands.
- Actual App PASS at 30000 x 20000: visible sparse stroke pixels, screen-sized display, no full composite allocation and tile undo.
- OPFS PASS: exact roundtrip, bad CRC refusal, extent reuse, session locks and stale session cleanup.
- Built standalone PASS JPEG/WebP WASM with connect-src none. Opaque Artifact sandbox PASS initialization/browser JPEG without local storage or OPFS.

Two unrelated existing harness failures were reproduced on baseline db0b7a6 and remain outside this optimization change: camera-regression (`Canceled Move changed geometry`) and object-selection-regression (unrelated object included by soft edge test). They are not included in the passing `npm test` list. No claim that every historical harness passes.

## Deliberate fallbacks and verified limits

- All optimization flags are ON by default. Disable them in Edit > Preferences > Performance or with `?perf=...`; URL overrides take priority. Opaque-origin worker restrictions take priority over worker-feature preferences.
- Native streaming export/file-size is JPEG with unchanged geometry and WASM selected. JPEG format dimensions are limited to 65500; tiled document UI currently permits up to 32767 per side. WebP/repost/other codecs retain their existing nonstreaming paths.
- Legacy tools, selected/alpha-locked painting, nonuniform baked transforms and some styles use materialization. The compatibility raster path is guarded at 16384 per dimension; baked transforms additionally retain a 32 MP guard. These are marked PERF-TODO tile-native. Uniform transforms and sparse native painting do not require that raster.
- Styled layers/groups use the existing exact effect renderer. Unsupported GPU features, no adapter, page pressure or errors fall back to Canvas2D. Later GPU blur/EDT effects were explicitly future work in the plan.
- Warm memory remains authoritative if scratch is absent or fails. Failure disables scratch writes and warns once; preserving pixels can exceed the warm budget. Budgets are managed estimates, not a browser process RAM cap.
- Sparse stroke fractional dab comparisons allow up to 4/255 rounding on software Canvas2D; GPU native CSS levels allows 2/255. Experimental paths are not universally byte-identical.
- No latency p50/p95/worst benchmark, 10 GiB quota stress, very large dense-document workload, or testing on other GPU vendors was performed. Correctness/size-bound tests do not establish speed or a universal document-size ceiling.

## Reproduction

Start `npm run dev -- --host 127.0.0.1 --port 5173`. Build, then start `npm run serve:build -- 5176` for the standalone-output suite. Run the three npm test commands above. The detached baseline server is only needed for the composite comparison, not those suites.

User files `docs/web-optimization-plan.md`, `.freebuff/` and `zz-donut.png` are excluded from commits.
