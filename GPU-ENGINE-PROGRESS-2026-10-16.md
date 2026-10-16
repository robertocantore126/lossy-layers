# GPU engine execution - 2026-10-16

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

## Remaining work

Phase 2 has not started at this checkpoint. It must meet all decision gates before phase 3. Phases 3-5 remain unimplemented. Phase 5 additionally requires the specified user Chrome session and a question before changing the default. Phase 6 must not be executed.
