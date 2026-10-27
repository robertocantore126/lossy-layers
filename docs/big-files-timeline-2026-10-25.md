# Big files: what is left, in order

25 October 2026, branch `perf/big-files-2026-10-25` (base `19d18b8`).

DeepSeek's session on this branch closed most of the cheap items from
[performance-scan-2026-10-25.md](performance-scan-2026-10-25.md) and wrote
down what it did in [engine-state-2026-10-25.md](engine-state-2026-10-25.md).
This file is the follow-on schedule: what has to happen next, in which order,
and what each step is checked against. It does not repeat the diagnosis; the
P-numbers refer to the scan.

## Where the branch stands

Nothing is committed yet. The branch tip is still `19d18b8`; DeepSeek's work is
in the working tree, mixed with older uncommitted changes from other sessions.

| Item | State | Where |
|---|---|---|
| P01 view path chosen by cost, not layer count | done | `src/core/admission.ts` (new), `compositor.ts` |
| P02 typed refusal for documents over the canvas area limit | half: only Flatten uses it | `canvas.ts` `docCanvas`, `compositor.ts` `compositeBanded` |
| P03 segmenter composite at model resolution | not started | `app.ts` `compositeAsync` |
| P04 `wholeSubject` counted on a ≤1024 px copy | done; `pictureMask` still document-sized | `tools/objectSelect.ts` |
| P05 memory shares add up to 100 % | done | `core/budget.ts` |
| P06 encode timer that re-armed every 80 ms | done | `ui/app.ts` |
| P07 eyedropper reads a CPU copy | done | `ui/app.ts` |
| P08 eviction time-boxed to 8 ms slices | done | `core/tiles/residency.ts` |
| P09 `identity` canvas per surface | half: clones share it, it is still layer-sized | `core/tiles/surface.ts` |
| P10 `histogram()` with no callers | open | `compositor.ts:754` |
| Allocation counts in traces | done | `core/trace.ts` `trackAllocation` |

No timing was measured. The gates that ran pass, except
`performance-regression` ("screen pan 300"), which fails on `19d18b8` too.

---

## Timeline

Effort is rough working time for one agent. Each phase ends on a gate; a phase
does not start until the one before has passed its gate, except where it says
the phases are independent.

### Phase 0 — land what exists (½ day)

1. **Split the working tree into commits by owner.** The modified files are not
   all from this branch's perf work:
   - perf (DeepSeek): `admission.ts`, `budget.ts`, `canvas.ts`, `compositor.ts`,
     `flags.ts`, `residency.ts`, `surface.ts`, `trace.ts`, the P04/P06/P07 parts
     of `objectSelect.ts` and `app.ts`, `admission-regression.html`, the two
     view-worker test pages, `package.json`;
   - `selectionOverlay.ts` / `viewport.ts`: the "overlay covers the whole
     holder" work from 2026-10-17, older than this branch;
   - `layerPanel.ts`: thumbnails that redraw once cold tiles load.
   Read each hunk of `app.ts` before staging; it carries more than one of these.
2. **Delete `histogram()` (P10).** Nobody calls it; a histogram panel, when one
   exists, gets its own worker and proxy size.
3. **Gate:** `npm test`, `npm run test:perf`, `npm run test:gpu` against a
   fresh dev server. `performance-regression` stays red as before.

### Phase 1 — measure before tuning (1–2 days)

The admission thresholds (worker at 24 layer-MP and 8 MP, engine at 64 and 16)
and the smaller memory shares are policy, not measurement. This phase gives
them numbers.

1. **Three loads** from the scan, generated with
   `scripts/generate-stress-project.mjs` or by hand: 6 MP / 8 layers;
   24 MP / 6 layers; 2000² / 1100 small layers. Add a 100 MP / 6 layers file:
   it is the case P01 was written for.
2. **Run the real app, not a component bench:** `node scripts/bench/drag.mjs`
   and `scripts/stress-responsiveness.mjs` on each load, A/B with
   `--perf=-admitByCost`. Record dab/pan/zoom p50/p95, time from release to the
   exact frame, and which route each frame took (`Compositor.route`).
3. **Check what `viewCost` counts.** It sums layer area inside `view.rect` in
   document pixels, but the composite target is view-sized. Fully zoomed out on
   100 MP, the cost reads ~600 while the pixels drawn are screen-sized (mips).
   Either that is the right proxy for the worker's real cost, or the cost needs
   `× scale²` (clamped by the mip level). Decide from the step-2 numbers.
4. **Eviction under the new shares.** Hot tiles now start evicting at 683 MB
   instead of 1024 MB (with `deviceMemory = 8`). On the 100 MP load, count
   evictions and re-decodes during a long stroke and a pan sweep; if a tile is
   evicted and re-read in the same gesture, the shares are wrong, not the cap.
5. **Artifact build.** Seven features (`tiles`, `lazyOpen`, `wasmCodec`,
   `streamEncode`, `filterWorkers`, `styleWorkers`, `scratchDisk`) are off in
   the sandboxed iframe (`flags.ts:59`). Run the 24 MP load in `dist/artifact.html`
   once, to have the number, then decide: refuse large documents there, or say
   in the UI that the published build is the light one.
6. **Gate:** a table of the numbers above committed under `docs/`, and the
   thresholds in `flags.ts` changed (or kept) on that evidence.

### Phase 2 — the remaining cheap allocations (2–3 days)

Independent of each other; any order.

1. **P03: segmenter composite at 1024 px.** `App.compositeAsync` composes at
   `k = min(1, 1024 / max(w, h))` and returns `k` with the canvas. `Source` in
   `objectSelect.ts` gets a `scale`; `crop`, `refined`, `closeUp`,
   `subjectShare` and the other callers (`wand.ts`, `fill.ts`,
   `magneticLasso.ts`) map coordinates through it. One change across five
   files, because it changes the contract. Wand and fill need the full-res
   composite for the pixels they read: they keep a full-res path (or read
   tiles), only the AI tools take the small one.
   Gate: `object-selection-regression`, `magnetic-lasso-regression`; Select
   Subject on 24 MP allocates ≤ 8 MB (visible in the trace's `alloc`).
2. **P04 residue: `pictureMask`.** The subject mask is still placed into a
   document-sized canvas before `subjectShare` reduces it. Count on the
   model-sized mask, upscale only the answer that is kept.
3. **P09 complete: a content handle that is not a canvas.** `canvas.ts` gets a
   handle with its own declared size, id and bounds; `markDirty`,
   `contentBounds`, `contentRef` and `io/lossyFile.ts:330` use it, and a
   surface's `identity` stops being a layer-sized canvas.
   Gate: `tiles-regression`, `tiled-project-regression`, `project-file-regression`;
   heap after opening the 100 MP file drops by about one layer-sized canvas per
   surface.
4. **Doc-sized allocations in `store.ts`.** Adjustment layers
   (`store.ts:401`) are document-sized canvases filled with white; group masks
   (`:944`) the same. Both are constant: make them solid tiled surfaces (the
   tile store already keeps solid tiles as 4 bytes).

### Phase 3 — tiled selection masks (≈1 week)

This is the root fix for P02 and the largest single step. Today every
selection commit allocates whole-document canvases (`selection.ts:130, 161,
170, 179, 204`), as do feather/border (`selectionKit.ts`), the magic wand,
Refine Edge (`segment/refine.ts:164`), `layerInDoc` (`commands/pixels.ts:37`)
and merge (`store.ts:903`). Past 16384² these throw; below that they cost
4 bytes × document per selection step.

1. Selection mask = `TiledSurface` (one channel stored as RGBA is acceptable
   at first; an 8-bit tile format can come later).
2. Port the operations one at a time behind a `tiledSelection` flag, in this
   order: rectangle/ellipse/lasso apply → add/subtract/intersect → invert →
   feather/border (halo per tile, like filters) → wand → Refine Edge → AI
   placement. Each one keeps the old path behind the flag until its gate passes.
3. The selection overlay (marching ants, tint) reads tiles in the view, never
   the whole mask.
4. **Gate:** `selection-ui-regression`, `raster-tools-regression`,
   `object-selection-regression` byte-identical with the flag on and off on
   documents under 16384²; a 20000² document opens, takes a rectangle
   selection, feathers it, fills it, without a `DocumentTooLarge`.

### Phase 4 — materialization paths (≈1 week, can overlap Phase 3)

`web-optimization-progress.md` lists the paths still marked PERF-TODO
tile-native: legacy tools, painting with a selection or alpha lock, non-uniform
baked transforms (guarded at 32 MP) and some styles, all going through a
whole-layer raster guarded at 16384 per side.

1. Painting with selection / alpha lock: clip per tile against the (now tiled)
   selection mask from Phase 3. This is the most common of the four on big
   files and should go first.
2. Non-uniform transforms: resample per destination tile from the source tiles
   that cover it.
3. Legacy tools and styles: list which ones still call the materializing path
   (grep the PERF-TODO marks), port or refuse them by name with
   `DocumentTooLarge`.
4. **Gate:** painting with a selection on the 100 MP load shows no
   layer-sized allocation in the trace.

### Phase 5 — export and save (3–4 days, independent of 3–4)

1. **Streaming export for every format.** Only JPEG through the WASM encoder
   streams (`streamEncode`); WebP, PNG and the repost codecs compose the whole
   document into one canvas, which is the last wall a user *must* hit because
   export needs every pixel. PNG can stream (deflate by rows); WebP cannot in
   the browser codec — for it, refuse above the canvas limit with a message,
   or use a WASM libwebp encoder fed in bands.
2. JPEG caps at 65500 per side, the tiled UI at 32767: keep it that way, but
   say so in the export dialog rather than in a failure.
3. **Gate:** `stream-regression`, plus a 20000² PNG export whose peak memory
   stays under one band.

### Phase 6 — GPU engine on by default (≈1–2 weeks, after Phase 1)

1. **Make the fallback visible (audit R14).** `engineFor` returns `null` for
   five reasons and says none of them. Put the reason in the status bar /
   performance panel.
2. Re-run the GPU gates (`npm run test:gpu`) and `drag.mjs` with `gpuEngine`
   on, on the Phase 1 loads. Turn it on by default only when it beats the
   worker on the 100 MP and stress loads and loses nothing on the small ones.
3. Then lower or remove the engine threshold so it is the default above the
   admission cost, with the worker as fallback.

### Phase 7 — one memory registry (≈1 week, last)

The five budgets now sum to 100 %, but each still evicts on its own and none
can refuse. Replace them with one registry that every cache asks before
allocating, that can say no (a tile stays cold rather than a `RangeError`),
and that feeds a memory bar in the UI. Gate: on the 100 MP load with 30 undos
and 40 styles, `tilesHot + tilesWarm + history + fx` stays under the declared
budget, and the heap agrees within the counters' declared exclusions.

---

## Engine changes outside the scan

The scan looked at allocations and gates. These are in the render engine
itself; most come from the [16 October audit](audit-rendering-engine-2026-10-16.md)
(R-numbers), re-read against today's code. Each one lists the phase it belongs
in.

### E1 — the view worker copies whole layers (R07) · with Phase 1, before tuning

P01 now sends the 100 MP / 6 layers file to the view worker, which is right.
But the worker's upload (`viewWorker.ts:228`) does `tiled.materialize(area)`
where `area` is the layer's whole content box, then `createImageBitmap` of it.
On 100 MP that is a 400 MB canvas per layer per content change, and past
16384 per side `materialize` refuses and the worker falls back to the main
thread. So the admission change routes big files *into* the path that copies
them whole.

- **Change:** upload tiles, not layers. The worker keeps a tile store keyed by
  tile id; the client sends only tiles whose version changed, as bitmaps
  transferred in batches, and the worker composes from tiles (its pyramid
  already works in tiles).
- **Gate:** a stroke on the 100 MP file uploads the tiles it touched, not the
  layer (count bytes per upload in the trace).

### E2 — scene signature rebuilt per frame (R11) · Phase 2

`Compositor.signature()` (`compositor.ts:590`) walks every layer and pushes 16
values, including a `JSON.stringify` of each adjustment, and a frame can build
it up to three times (`:792`, `:817`, `:860`). That is O(layers) main-thread work
per frame whichever path draws the pixels, so the worker can be fast while
the UI is not.

- **Change:** a scene revision bumped by `Store` on any layer-metadata change,
  plus per-layer revisions; the signature becomes `[docRevision, epoch, …]`.
  The adjustment JSON is computed when the adjustment changes, not per frame.
- **Gate:** `compositeView` self time on the 1100-layer and 4096-layer loads
  with the pointer still; the key build drops out of the profile.

### E3 — stale worker jobs run to the end (R12) · Phase 2

A worker compose already sent finishes before the next one starts. On a large
file a superseded frame can cost hundreds of ms, which is what the user sees
as "it caught up late".

- **Change:** split the job per pyramid tile and check a generation number
  between tiles, so a superseded job stops at the next tile boundary. Do not
  restart the worker: rebuilding its scene costs more.
- **Gate:** the release-to-exact time in `drag.mjs` after a fast pan, with the
  time spent in discarded results recorded.

### E4 — filters run on a whole-layer canvas · Phase 4

`runFilterAsync` (`filters/run.ts:122`) splits the work into 512² jobs with
halo, but it takes the layer as one canvas and assembles the result into one
canvas of the filtered area. On a tiled layer that means materializing the
layer first (16384 limit, 400 MB on 100 MP) and a second full-size output.

- **Change:** read the halo'd 512² blocks straight from the surface's tiles
  and write results into a new surface's tiles (copy-on-write, so undo stays
  cheap). The dialog preview already uses a proxy above 4 MP and can stay.
- **Gate:** Gaussian Blur on a 20000² layer completes, with no allocation
  larger than a block in the trace; `filter-workers-regression` unchanged.

### E5 — layer-style caches sized to the whole layer (R06, R09, R10) · Phase 2–3

Three related costs that grow with layer size rather than view size:
style snapshots are taken before a worker is free, so queued jobs hold
bitmaps (R06); the unit cache allocates a canvas the size of the transformed
document per entry with a fixed 96 MiB budget that keeps at least one entry
even when it is larger (R09); and the style key includes a global epoch, so an
edit to one layer can invalidate the effects of all others (R10).

- **Change:** cap snapshots in flight (take them when a worker is free, after
  checking who owns the buffer); refuse unit-cache entries above the budget and
  tie the budget to `fxBudget`; replace the epoch in `stylePixelKey` with the
  inputs it stands for, once the per-layer revisions from E2 exist.
- **Gate:** `group-fx-cache-regression`, `style-workers-regression`; on a
  100 MP file with 10 styled layers, painting on one layer recomputes only that
  layer's effects (count `styleRenders`).

### E6 — GPU engine reads level-0 tiles at every zoom (R14, R03) · Phase 6

The GPU atlas holds a fixed number of 256² pages (`gpu/pages.ts:28`, set by
the budget and texture-array limits), and the engine asks for the source tiles
of every visible layer at full resolution. A 100 MP layer fit to the screen is
about 1500 tiles, so on exactly the files the engine is for, a zoomed-out view
is refused and falls back to the CPU. Its sampling also reads four texels
whatever the zoom, so fine detail aliases at 25 % (R03).

- **Change:** the engine samples from the tile pyramid level that matches the
  zoom (the same levels the worker already builds), which bounds the tiles per
  frame by screen size instead of document size and fixes minification at the
  same time.
- **Gate:** at fit on the 100 MP load the engine stays on (no fallback reason
  logged, see Phase 6.1); a 1 px checkerboard at 25 % matches the CPU view
  within the GPU gates' tolerance.

### Also check in Phase 1

On 2026-10-16 the tile pyramid (default on) measured 5–6× slower than the
legacy view on drags in the real app. Re-measure it on the Phase 1 loads
before any of E1–E6: if it is still slower, that comes first, because every
item above assumes the pyramid is the fast path.

---

## Order at a glance

```
Phase 0  land + split commits          ½ day
Phase 1  measure, tune thresholds      1–2 days  + pyramid re-check, E1 worker uploads tiles (2–3 days)
Phase 2  P03, P04 residue, P09, store  2–3 days  + E2 scene revision, E3 cancel stale jobs, E5 style caches
Phase 3  tiled selection masks         ~1 week   ┐ can overlap
Phase 4  materialization paths         ~1 week   ┘ (4.1 needs 3) + E4 tile-native filters
Phase 5  streaming export              3–4 days  (independent)
Phase 6  GPU engine default            1–2 weeks (needs Phase 1) + E6 engine reads pyramid levels
Phase 7  memory registry               ~1 week
```

E1 is the most urgent: the admission change already on this branch sends big
files to the worker, and the worker currently copies their layers whole.

Phases 3–5, E1, E4 and Phase 7 can instead be done once, in WASM: see
[wasm-tile-store-architecture.md](wasm-tile-store-architecture.md). Its first
step (M1, a standalone probe) can run beside Phases 0–1.

Phases 0–2 make the existing work trustworthy and remove the cheap
document-sized costs. Phases 3–5 remove the 16384² wall for selections,
painting and export. Phases 6–7 are where the speed on very large files comes
from, and should not start before Phase 1 has numbers to compare against.
