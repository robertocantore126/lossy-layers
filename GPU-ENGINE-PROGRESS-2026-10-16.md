# GPU engine execution - 2026-10-16

Update after commit 82984a4: see [GPU-ENGINE-RECHECK-2026-10-16.md](GPU-ENGINE-RECHECK-2026-10-16.md). The revised drag and whole-viewport performance gates now pass in the direct GPU graph benchmark. The recommendation below to abandon GPU work is historical and superseded by that recheck; one forced-graph correctness page still fails, so phase 3 has not started.

Requested scope: phases 1-5 of PIANO-GPU-ENGINE-2026-10-16.md; phase 6 excluded. No push or merge. Started on perf/performance-plan-2026-10-16 at cc63512 with no tracked changes. Unrelated untracked files preserved.

## Phase 1: passed

Instrumentation commit: 86f9273. Resident-pages commit follows this report.

Hardware: Chrome headless with --enable-unsafe-webgpu, NVIDIA / Ampere. No SwiftShader and no personal Chrome sessions used. CDP downloads denied. This is not a test on the user's interactive Chrome.

Baseline reports:
- stress-output/bench-2026-10-16T17-06-19-058Z.json
- stress-output/bench-2026-10-16T17-08-21-037Z.json

Final phase-1 reports:
- stress-output/bench-2026-10-16T17-21-33-973Z.json
- stress-output/bench-2026-10-16T17-23-14-592Z.json

GPU tile benchmark levels are octave reductions (scale = 2^-level), not the CPU pyramid's sqrt(2) levels. The view benchmark separately measures the actual .35 camera scale.

| Level | Baseline hot ms, two runs | Resident hot ms, two runs | Baseline hot uploads | Resident hot uploads |
|---|---|---|---|---|
| 0 | 1108.5 / 998.7 | 901.7 / 907.1 | 0 | 0 |
| 3 | 2206.0 / 2182.6 | 639.3 / 640.7 | 2271 | 0 |
| 6 | 4001.1 / 3985.3 | 893.9 / 849.4 | 4878 | 0 |

The level-0 change is small relative to the baseline's roughly 10.4% run-to-run spread; no substantial level-0 speed claim. Levels 3 and 6 improve far beyond this spread, backed by eliminated uploads. The root still executes 9859 draws at level 0. This phase does not satisfy the phase-2 100 ms target.

Final two runs, deviation from their mean: GPU hot timings <=2.6%, cold timings <=1.8%; drag/erase/brush release-to-exact <=6%; CPU view cold/new-level/pan <=4.8%. Ready-frame revisits initially had 0.6-1.7 ms single-sample timer/JIT noise above 20%; the benchmark now warms 50 frames and reports p50/p95/worst over 300 ready draws. Final revisit medians .7/.6 ms and .3/.3 ms (<=7.7% deviation). No gate was relaxed.

Neighbor renders: 0 reuploads of previously seen tiles at every level. Level 0 uploads 5 newly encountered tiles; levels 3 and 6 upload none.

TiledSurface.commit already installs new immutable tile IDs synchronously for each touched tile; no extra tile version is required. The new test checks that a small stroke changes one tile identity, uploads exactly that tile, and displays the new pixel.

The atlas packs four 256px pages in each 512px array slice, removing the old effective 512 MiB cap. gpuMemMb defaults to 75% of memoryBudgetMb(), capped by adapter array layers. On this machine that is 8192 pages / 2 GiB allocated, rather than the old 2048 pages / 512 MiB. This is a material memory-for-upload tradeoff. If a scene exceeds the configured capacity it streams with pins for unsubmitted commands; future-consumer preservation applies when its working set fits. GPU rendering stays opt-in.

All owned GPU textures, including effect temporaries, are counted. Swapchain textures are browser-owned and excluded. stress-output/bench-gpu-tile-2026-10-16T17-13-44-472Z.json records five actual readProject/prepare/render/clear cycles of the stress fixture. Each open retains exactly 2147483648 texture bytes and one atlas; each close retains 0 bytes with created == destroyed. Peak owned texture allocation is 2373564992 bytes. Driver staging memory is not measured; uploads wait every 32 tiles and arena destruction waits for submitted work.

Document replacement clears the display GPU and purges the previous CPU/worker view, including the worker client's GPU. Clearing during a render is deferred until queued work completes.

Validation:
- npm test: 23/23 pages ALL PASS (stress-output/phase1-test.log).
- npm run test:gpu: 11/11 pages ALL PASS, including new residency regression (stress-output/phase1-gpu-test.log).
- npm run build: passed (stress-output/phase1-build.log).
- Negative controls actually run: remove future protection -> evicted next consumer; revert packed sampler -> new tile not shown; clear residency each render -> hot render reuploaded pixels. Logs: stress-output/mutant-{future-consumer,packed-sampling,reupload-all}.log. All mutations restored.
- GPU/CPU pixel differences unchanged from baseline: at level 0 mean .6483, max 27, 0% pixels over 40; at level 6 mean 1.3405, max 214, 2.6413% over 40. These are pre-existing differences, not a declaration of exact parity.

## Phase 2: decision gates failed; stop before phase 3

Implemented an experimental render graph, guarded by gpuGraph (default false):
- Styled leaves retain rgba8unorm premultiplied body/below/above textures. Isolated, masked or styled groups retain results in document-space bounds, at power-of-two resolution steps. Plain pass-through groups traverse children directly.
- Pixel/mask/style/light/placement/opacity/visibility/order/adjustment identities propagate to ancestors. Pending dirty rectangles survive skipped renders. Unstyled groups with unchanged bounds patch their damaged rectangle with scissored passes; styled groups rebuild fully.
- Separate gpuNodeMb budget (default 25% of memoryBudgetMb), LRU protecting current nodes and their ancestors. Clear and device loss destroy graph textures.
- Up to 32 consecutive plain siblings share one fragment pass, with placement, scale, opacity, fill and all blend modes. Intermediate quantization matches the legacy rgba16float attachments.
- lastStats counts actual render/compute passes, uploads/bytes/reuploads, cached/recomputed nodes and recomputed pixels. Tile statistics include preliminary group-overlay box renders, which the old instrumentation omitted.

Graph implementation commit: 4fa6ab0. Decision reports:
- stress-output/bench-gpu-tile-2026-10-16T17-34-58-306Z.json
- stress-output/bench-gpu-tile-2026-10-16T17-40-50-672Z.json

Reproduce on the running Vite server with `node scripts/bench/gpu-tile.mjs --level=0 --decision`. This enables the graph only in the isolated benchmark profile, warms both the GPU and a persistent CPU tile worker, compares the same .35 tile, and moves fixture layer index 22 by (240,150) on the main thread. Use `--graph` for ordinary graph tile measurements; omit it for the resident legacy GPU. The profiler samples the main thread over the entire benchmark, including loading and the CPU reference, so its aggregate profile is not a drag-only profile.

| Decision gate | First result | Repeat | Required |
|---|---|---|---|
| Warm level-0 tile | 78.1 ms | 46.2 ms | <=100 ms |
| New .35 level, same tile | GPU 1148.7 ms / CPU 450.1 ms | GPU 952.5 ms / CPU 316.5 ms | GPU faster |
| Layer-22 move, API plus GPU and bitmap snapshot | 397.9 ms | 371.0 ms | <=150 ms |

Warm tiles execute 462 render passes, 0 compute passes and 0 recomputed nodes. The timing spread on this first warm sample is substantial; both observed samples meet 100 ms, but this is not a general latency guarantee. Cold level-0 wall time is 7299.6 / 6294.4 ms, including initial group content-box scans and node creation.

The repeat splits the drag into **298.6 ms group-overlay content-box rebuilding** (3213 passes) and **70.9 ms graph rendering**. Thus about 80% of this drag's time is the retained legacy box-preparation render, not uploading layer pixels. New-level time is **948.5 ms graph rendering**, with only 1.5 ms in box preparation: the new resolution still incurs 1853 node builds and tens of thousands of API passes. The repeat confirms both failed timing gates by large margins. Graph caches retain about 492 MiB at step 1 and about 622 MiB after also visiting step .5, in addition to the 2 GiB page atlas.

The warm root is much cheaper (192 counted layer draws versus 9859 previously, 462 total passes), but that does not make a new level or an edit fast. A new .35 level recomputed 1853 nodes / 17173284 pixels with 20234 compute passes. The drag recomputed 3 graph nodes / 823750 pixels, but still used 2294 render and 1583 compute passes, including the legacy group-overlay content-box rebuild. Neither edit uploaded pixels. The CPU worker ran 161 style computations for the same new-level tile. No real-app GPU-engine performance claim is made: phases 3-5 were not started.

Validation:
- npm test: 23/23 ALL PASS (stress-output/phase2-test.log).
- npm run test:gpu with ordinary defaults: 12/12 ALL PASS (stress-output/phase2-gpu-test.log). The added graph page explicitly enables the prototype.
- npm run build: passed (stress-output/phase2-build.log).
- Forced graph across the entire GPU suite (LOSSY_TEST_PERF=gpuGraph): only 9/12 pages pass. gpu-effects-regression, gpu-styles-regression and gpu-alpha-effects-regression fail CPU tolerances (stress-output/phase2-graph-gpu-test.log). Examples: outside stroke at view .5, max 62 / mean .621 / far .14%; gradient-overlay max 3; innerGlow max 3 / mean .501875. The graph therefore fails a correctness gate as well as performance gates. Ordinary green tests must not be reported as graph-wide correctness.
- The new dedicated test passes 50 deterministic move/opacity/visibility/style/brush/mask/order edits against fresh graph renders (max <=2) and its CPU tolerance; a local move rebuilds only the styled leaf and parent, with partial group damage. Thirty-two plain siblings with mixed blends use one pass and match the legacy GPU within 2. This small scene does not replace the comprehensive failed effect suites.
- Negative controls actually run and restored: disabling ancestor identities fails the differential on edit 0 (max error 191); forcing full damage fails the local recomposed-pixel bound (28900 pixels). Logs: stress-output/mutant-graph-differential.log and stress-output/mutant-graph-full-damage.log. Final positive test: stress-output/graph-test-final.log.
- Stress tile pixel comparison at level 0 stays within the original envelope: mean .6478, max 27, 0% over 40.

The plan explicitly says: "Se i gate non passano: fermati" and "Non passare alla fase 3." The prototype remains disabled. Recommendation: simplify the CPU view path, keeping its reusable group/effect caches and removing competing gesture/prefetch work, instead of building the GPU worker/readback/removal phases on this result. Further GPU work requires the user's decision after these numbers.

## Remaining work

Phases 3-5 remain unimplemented because phase 2 did not pass. Phase 5 additionally requires the specified user Chrome session and a question before changing the default. Phase 6 was excluded and was not executed. No push or merge.
