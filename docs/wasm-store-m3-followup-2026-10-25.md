# M3 follow-up: eager handles, deferred preview, pending identities

25 October 2026, `perf/wasm-tile-store`, starting at `81bee56` plus the
uncommitted eager-store change. Two supporting agents reviewed/implemented
independent stroke work and reviewed M4 dependencies. All measurements below
were taken in this follow-up session; earlier reports are historical.

## Decision

Keep eager storage for canvas commits touching at most 32 tiles, behind the
existing default-off `wasmStore` flag. It eliminates the next stroke's tile
readbacks and reduces its commit time in the controlled experiment. It moves
work to the preceding canvas commit; it is not a free speedup. Larger commits
still use idle eviction.

Keep demand-driven preview rasterization behind `wasmPaint` + `wasmStore`.
Coverage was already the source of the commit mask; the new change avoids
converting it to RGBA on every input event and at successful pointer-up.
Displayed previews still use a canvas, and stroke samples/coverage still run
on the main thread. This is not the design's final worker-owned stroke engine.

**M3 is not closed, so do not begin M4-M6.** The full workload still exceeds
the handoff's latency target, particularly the wide brush. Selections, other
blend modes and multicolour plugin brushes still use their compatibility paths.

## Correctness fix found by the flag-on gate

`large-tiled-app-regression` initially failed with both flags enabled:
`large stroke pixels absent`. `commitMask` used to install tile identities only
after its worker reply, so `surface.ready()` could return while a stroke was
still unrepresented. A history clone or an overlapping edit could likewise
miss that stroke.

It now publishes immutable pending tiles before yielding, waits for captured
predecessors before looking up handles, pins them through the request, and
fills the same identities when work completes. It never rewrites map slots
after awaiting. Worker failure completes those identities with a per-tile
canvas fallback, preserving snapshots and successor edits. `false` is returned
only before publication. The fallback is bounded to tile-sized canvases and
retains the ordinary Canvas rounding behavior.

`wasm-store-pending` proves immediate readiness, overlapping commits without
awaiting, snapshots taken during work, one injected worker failure, and a mask
commit following an unfinished canvas commit. All passed. An unrecoverable
worker that also prevents reading an old store-only tile remains an error;
this is not recovery from lost authoritative pixels.

## Controlled eager comparison

Command (PowerShell, server already running on localhost:5175):

```powershell
$env:LOSSY_TEST_BASE_URL='http://localhost:5175'
node scripts/run-browser-cdp-checks.mjs wasm-store-paint wasm-store-eager
```

The final run of `wasm-store-eager`, three alternating-order pairs on a real
photo, gave:

| Path | Prior canvas commit ms | Next mask commit ms | Longest scheduling gap ms | Tile readbacks in next commit |
|---|---|---|---|---|
| Legacy 1 | 4.60 | 8.70 | 3.10 | 12 |
| Eager 1 | 6.30 | 4.90 | 0.40 | 0 |
| Eager 2 | 6.30 | 5.60 | 0.50 | 0 |
| Legacy 2 | 3.50 | 14.00 | 5.00 | 12 |
| Legacy 3 | 4.80 | 5.90 | 1.80 | 12 |
| Eager 3 | 5.90 | 5.60 | 2.70 | 0 |

The experiment computes the mask before timing the commit, isolating tile
readback/handoff. The full paint workload below includes mask extraction.
There were exactly 12 eager handles before painting, versus zero on the
legacy path, and all resulting tiles had handles without JS bitmaps. Zero
readbacks are instrumented calls to `getImageData`, not inferred from timing.
Do not generalize the small scheduling gaps to input-to-display latency.

The same command verified text/shape commits, partial edge tiles and history
byte-for-byte, and a 40-tile commit retained 40 bitmaps with zero eager handles
(18.70 ms, 19.30 ms scheduling gap). It is a bounded-threshold check, not a
large-document throughput benchmark. Timing is noisy: earlier paired runs in
this session also passed, with eager next commits of 4.5-6.0 ms and occasional
scheduling outliers. Do not assert a fixed sub-2.5 ms guarantee.

## Full paint workload: negative latency result retained

Final `wasm-store-paint` run, same command above, `ALL PASS` (7 cases):

| Workload | Measured result |
|---|---|
| Canvas soft stroke | commit 3.3 ms + explicit deflate 107.7 ms = 111.0 ms; 1263 KiB encoded |
| Mask soft stroke handoff | 17.7 ms; 12 handles, zero JS bitmaps |
| Second soft stroke, including mask extraction | 13.8 ms, longest scheduling gap 4.7 ms |
| Canvas wide stroke | commit 3.4 ms + explicit deflate 86.7 ms = 90.1 ms; 913 KiB encoded |
| Mask wide stroke handoff | 18.1 ms; 12 handles, zero JS bitmaps |
| Second wide stroke, including mask extraction | 15.9 ms, longest scheduling gap 6.2 ms |
| Soft pixel comparison | 638643/786432 identical, max channel delta 1, mean 0.0741 |
| Half-opacity hard comparison | 705714/786432 identical, max delta 2, mean 0.0497 |
| Pixel brush and full hard erase | each 786432/786432 identical, max delta 0 |
| Real app stroke | 14/14 tiles stored, undo clean |

These are **different storage endpoints**, not a same-residency compression
benchmark: after the soft mask handoff the whole worker held 5632 KiB raw,
353 KiB warm and zero cold bytes; after the wide handoff, 5376 KiB raw,
6608 KiB warm and zero cold bytes. Neither handoff grew scratch. Those tier
figures include prior/history tiles. A zero follow-up encode cost does not
mean zero work remains or that pixels are on disk. The separate residency
gate did prove actual spill: 36 tiles evicted, 1 cold tile, 0.3 MB scratch,
zero mismatches in both readback passes.

The old self-rescheduling timer included the browser's nested-timer clamp.
Both timing gates now use MessageChannel to report event-loop scheduling
gaps; old timer-gap figures are not directly comparable. The canvas side now
disables `wasmStore` explicitly, avoiding eager storage followed by redundant
legacy deflate. Existing pixel assertions were not weakened.

## Preview evidence

```powershell
node scripts/run-browser-cdp-checks.mjs wasm-stroke-preview
```

All five cases passed: soft, pixel, wet/pressure, scatter/jitter, and feather
breakup. In each case 14 updates produced no RGBA until display requested it;
one demand produced one rasterization, a clean demand produced none, and final
mask extraction produced no RGBA. Masks and displayed/fallback canvases were
byte-identical to the eager preview path, including sparse-origin growth.
This proves work suppression and pixel parity, not a measured UI speedup.

## Validation completed this session

```powershell
npx tsc --noEmit
npm run build
git diff --check

$env:LOSSY_TEST_BASE_URL='http://localhost:5175'
node scripts/run-browser-cdp-checks.mjs wasm-store-pending wasm-store-eager wasm-stroke-preview wasm-store-paint wasm-store-blend wasm-store-regression tiles-regression residency-regression scratch-regression tile-pyramid-regression sparse-stroke-regression tiled-project-regression large-tiled-app-regression save-safety-regression tool-options-regression async-tools-regression project-file-regression raster-tools-regression

$env:LOSSY_TEST_PERF='wasmStore,wasmPaint'
node scripts/run-browser-cdp-checks.mjs large-tiled-app-regression raster-tools-regression tiled-project-regression save-safety-regression project-file-regression tile-pyramid-regression sparse-stroke-regression
```

All listed pages ended in `ALL PASS`; typecheck/build/diff check passed.
Default-path pages ran without a perf override; the WASM-specific pages set
their own flags. Flag-on checks passed after fixing the pending-identity cause.
No Rust/WASM source changed, so Rust tests and WASM rebuild were not rerun.
Not run: full npm test/GPU suites, built-wasm-regression, interactive browser
smoke, the 4 GiB benchmark, 20000-square blur, model downloads or isolation.
No current-session result is claimed for those.

## Restart point and M4 dependency review

First measure mask extraction separately from worker transport and blending on
the full soft/wide workloads. The controlled experiment excludes extraction;
the full gate includes it. Do not attribute all of their difference to one
function without a phase measurement. Continue toward worker-owned coverage
or bounded mask generation without changing preview/pressure/dynamics pixels.
Only after the M3 latency criterion is satisfied should M4 begin.

The design file is absent from this worktree but was read, without modifying
it, at `../lossy-layers/docs/wasm-tile-store-architecture.md`. M4 review found:

- `filters/run.ts` still builds area/full-source outputs despite block jobs.
- Filter dialog opening, preview and apply read `l.canvas`, whose tiled
  accessor materializes; skipping `Store.materialize()` alone is insufficient.
- Gaussian Blur is Canvas `filter=blur(...)`; a Rust kernel needs a specified
  premultiplied reference and measured differences rather than assumed parity.
- Selection operations still allocate document-sized canvases; alpha lock
  also reads full canvases. Surface identity canvases are layer-sized metadata,
  so an allocation gate must explicitly distinguish metadata from pixel buffers.

The first M4 slice needs immutable region descriptors/read/write operations,
bounded block+halo work and transactional surface replacement, followed by a
preview representation that never scales back into a full-layer canvas.
The 20000-square gate must prove nonuniform pixels, actual tile visits/spill,
edge/halo correctness and undo. No M4 implementation was made this session.
