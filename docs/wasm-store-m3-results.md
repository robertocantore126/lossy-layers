# WASM tile store — M3 results: painting into the store

25 October 2026, branch `perf/wasm-tile-store`. Follows
[wasm-store-m1-results.md](wasm-store-m1-results.md) (the store, its OPFS
backend and the bench) and [wasm-store-m2-m6-notes.md](wasm-store-m2-m6-notes.md)
(M2: the warm and cold tiers in the worker).

M3 is the milestone where a stroke stops being a picture composited onto tiles
and becomes a coverage mask composited **inside** the tile store. It is
implemented behind `wasmPaint` (default off, needs `wasmStore`) and it is only
half of the milestone: the commit is tile-native, the stroke engine is not.

## Follow-up session, 25 October 2026

Current evidence and restart instructions are in
[wasm-store-m3-followup-2026-10-25.md](wasm-store-m3-followup-2026-10-25.md).
The eager-store change is verified and retained, preview rasterization is
deferred until display demand, and pending commits now publish identities
synchronously so readiness, overlapping edits and history see the work.

**Update, later on 25 October: the latency criterion is met** (2.5 ms blocked,
9.8 ms per stroke over store-backed tiles, wide brush included), after the
causes were measured rather than guessed; see "M3 latency gate: met" in the
follow-up. `wasmPaint` stays default-off and the scope limits below still hold.
M4–M6 have partial experimental slices only. All numbers in the sections
below are from the earlier session, not remeasurements in the follow-up. Their
timer probe
included nested timer delays, and their canvas comparison also used the
experimental store during the canvas commit after eager storage was added.
The updated gate uses MessageChannel and explicitly disables the store for A.

The earlier claim that handing a tile to the store means it is already
compressed or out of RAM is withdrawn: the follow-up reports raw/warm/cold
worker bytes. In particular, zero scratch growth is not proof of disk spill.

## What changed and why

### 1. `fx_blend_mask_new` (`native/fx-tiles/src/wasmio.rs`)

`fx_blend_mask` composites into a tile the store already holds: it reads the
tile out, blends, and puts it back as a new tile. A stroke's first touch of a
tile has no such tile — the pixels are still in a JS bitmap — so the obvious
route was `fx_put` then `fx_blend_mask`, which copies the tile twice, keeps a
temporary tile alive and needs an eviction to get rid of it. `blend_new` takes
the pixels from linear memory instead: copy once, blend, put. Both entry points
share `apply_mask`, so the pixel arithmetic is the one `blend.rs` documents and
tests; there is no second implementation to drift.

### 2. `TiledSurface.commitMask` (`src/core/tiles/surface.ts`)

The same commit as `commit`, from a coverage mask instead of a canvas:

```ts
await surface.commitMask(mask, maskRect, color, alpha, mode, area, clip?)
```

For every tile the mask touches: if the tile already has a store handle, use it;
otherwise `ensureHot` + `bytesOfTile` to get its pixels across once. Then one
batched message to the worker, which returns one new handle per tile. The new
tiles carry `wasmId` and **no bitmap**; the old tiles are untouched, which is
what keeps history working without a copy. Returns `false`, having changed
nothing, when the store is off or the commit failed, and the caller falls back.

### 3. The batch (`src/core/tiles/fx/worker.ts`, `src/core/tiles/wasmTier.ts`)

`commit` uploads the mask once and blends each tile from it, converting the
tile's layer-space corner into the `(ox, oy)` the Rust side wants. Without the
batch, a stroke's twelve tiles would pay twelve mask copies and twelve message
round trips instead of one.

### 4. The tool (`src/tools/paint.ts`, `src/core/brush.ts`)

At pointer-up the brush is one colour over its coverage, so `commitAsMask`
commits that coverage as a mask. The coverage comes from the engine's own
`CoverageMap` (`BrushStroke.maskOf` → `CoverageMap.toMask`), which is tiled and
already in memory — not from `getImageData` of the stroke's canvas. `toMask`
shares its per-pixel alpha with `toImageData`, so a mask commit and a canvas
commit cannot disagree about coverage; only the composite's rounding differs.

It declines — and the canvas commit runs — when the stroke is not that shape:

- a **selection**, which is a mask rather than a rectangle (the store is only
  told rectangles so far);
- any blend mode other than Normal and Clear.

`BrushStroke.colorWord` is new: the stroke's colour as `0xAABBGGRR`, the word
the store's blend takes.

## The numbers

Same workload both ways: a 1024×768 surface tiled from a real photo
(`scripts/wasm-store/assets/photo.jpg`), one stroke from the real brush engine
along a curved path, committed once through `commit` (canvas) and once through
`commitMask` (store). "blocked" is the longest gap in a zero-delay timer while
the commit ran, i.e. the main thread not being able to paint.

```
LOSSY_TEST_BASE_URL=http://localhost:5175 node scripts/run-browser-cdp-checks.mjs wasm-store-paint

PASS 7 cases
  end to end (12 tiles): canvas 114.9 ms = commit 3.7 + out of RAM 111.2 [0 hot, 1263 KiB deflated]; mask 10.0 ms = commit 10.0 + out of RAM 0.0 [0 hot, 12 in the store, 0 KiB LZ4 in the store, 0.0 MB written]; a second stroke over the same tiles 9.8 ms, 4.3 ms blocked
  end to end, wide brush (12 tiles): canvas 85.2 ms = commit 3.5 + out of RAM 81.7 [0 hot, 913 KiB deflated]; mask 20.5 ms = commit 20.5 + out of RAM 0.0 [0 hot, 12 in the store, 0 KiB LZ4 in the store, 0.0 MB written]; a second stroke over the same tiles 14.0 ms, 5.6 ms blocked
  soft round, opacity 1: 638643/786432 identical (81.208 %), max delta 1, mean 0.0741, canvas 2.5 ms / 2.7 ms blocked vs store 10.3 ms / 4.7 ms blocked, mask 944x634, 12 tiles in the store, 0 with a bitmap
  hard round, opacity 0.5: 705714/786432 identical (89.736 %), max delta 2, mean 0.0497, canvas 2.1 ms / 2.1 ms blocked vs store 8.1 ms / 5.7 ms blocked, mask 879x509, 12 tiles in the store, 0 with a bitmap
  pixel brush, opacity 1: 786432/786432 identical (100.000 %), max delta 0, mean 0.0000, canvas 2.4 ms / 2.6 ms blocked vs store 3.7 ms / 2.4 ms blocked, mask 874x470, 12 tiles in the store, 0 with a bitmap
  hard erase, opacity 1: 786432/786432 identical (100.000 %), max delta 0, mean 0.0000, canvas 2.7 ms / 2.8 ms blocked vs store 8.2 ms / 4.2 ms blocked, mask 879x509, 12 tiles in the store, 0 with a bitmap
  app-level brush stroke: 14 of 14 tiles store-backed, 0 cold on disk, scratch 0.0 MB, wasm 18.3 MB peak, handles 78, undo clean
ALL PASS
```

Run-to-run spread on the timing lines is roughly ±20 % on this machine; the
pixel counts are exact and do not move.

### Identical bytes

Two cases are **byte-identical**, every pixel of the surface:

| case | identical | max delta |
|---|---|---|
| pixel brush, opacity 1 | 786432/786432 (100 %) | 0 |
| hard erase, opacity 1 | 786432/786432 (100 %) | 0 |

That is not luck: at coverage 255 and opacity 1 the composite is the colour,
and a full erase is zero, so there is no rounding for the two implementations to
disagree about. Everything else differs by rounding, because a canvas multiplies
the colour by the alpha and then rounds while a coverage mask rounds the alpha
to 8 bits first:

| case | identical | max delta | mean delta |
|---|---|---|---|
| soft round, opacity 1 | 81.208 % | 1 | 0.0741 |
| hard round, opacity 0.5 | 89.736 % | 2 | 0.0497 |

At 50 % opacity the step is 127.5/255, so a channel can land two steps apart.
A ±1 or ±2 difference over a feathered edge is invisible; the gate asserts it
rather than tolerating a blank cheque.

### Total work per edit — where M3 actually wins

The commit is not the cost of an edit. A canvas commit is cheap (3.7 ms for 12
tiles) and leaves each tile with a bitmap that `residency.ts` deflates later,
whenever the budget runs out: 111.2 ms for those twelve tiles, at 1263 KiB
compressed. A mask commit is more expensive at pointer-up (10.0 ms) and leaves
nothing to do, because the store has already LZ4'd the tile in the worker.

- **total work to get the same twelve tiles out of RAM and compressed: 114.9 ms
  (canvas) vs 10.0 ms (mask), 11× less.** The saving is the codec, not the
  composite: `createImageBitmap` + `getImageData` + the planar delta filter +
  deflate is ~9.3 ms a tile here, the store's LZ4 path on the same tile is a
  fraction of that.
- **main-thread blocking at pointer-up does not improve: 3.7 vs 10.0 ms for the
  commit, and a longest block of 2.5 vs 4.3–4.7 ms.** Taking the mask from the
  coverage map instead of `getImageData` (4.7 → 4.3 ms, which is inside this
  machine's run-to-run noise) removed about a millisecond of it; what is left is
  the per-tile readback for tiles the store has not seen, ~0.13 ms each, plus
  marshalling the mask. This is the honest negative result of M3 as implemented.
- **a second stroke over the same tiles costs 9.8 ms** with 4.3 ms blocked: no
  readback, because every tile already has a handle. That is the shape the
  steady state has, and it is still slower at pointer-up than the canvas path —
  the difference is that the canvas path's work has simply been moved to idle
  time.

### End to end in the app

The last case drives the real `brushTool` through the real `Store` on a
2048×1536 tiled layer: the stroke commits, all 14 touched tiles are store-backed
with no bitmap, the painted pixel is the brush's colour at full alpha, a pixel
outside the stroke is untouched, the tiles survive an eviction and read back
identical, and `history.undo()` removes the stroke (the old tile identities were
never modified, which is what makes that work without a copy).

## What is still not tile-native

- **The stroke engine's live preview.** `BrushStroke` still copies its coverage
  into a canvas (`CoverageMap.toImageData` → `putImageData`) on every input
  event, because the overlay the compositor draws is a canvas. The commit no
  longer reads it back, so this costs the stroke, not the commit.
- **Tiles are not born in the store.** `TiledSurface.commit` still produces
  bitmaps, so the first stroke over any surface pays `bytesOfTile` per touched
  tile. Making `commit` write into the store (and decode only for display) is
  the other half of M3 and the only way the stall number moves.
- **Selections** are masks, not rectangles; the store's clip is a rectangle, so
  a stroke with a selection takes the canvas path. The next step is a second
  mask rather than a rectangle.
- **Blend modes.** Normal and Clear only. The other seventeen in `paint.ts`
  (`multiply`, `screen`, `overlay`, …) are canvas-only for now.
- **Plugin brushes** (`brushTool.ts`) draw arbitrary colours per dab, so a
  single `colorWord` cannot describe them; they keep the canvas path.
- **Mask targets** work because a mask's colour is white, but they are untested
  by this gate.

## Recommendation

**Keep M3, leave `wasmPaint` off by default, and do not start M4 yet.**

Against the criterion M1 set for the store (B wins on stalls *and* throughput
with identical bytes), M3 wins on total work by an order of magnitude and is
byte-exact exactly where bytes are predictable, but it does **not** win on the
stall: the commit is 2–4× slower at pointer-up and the longest main-thread block
is unchanged, because the stroke and the tiles still arrive as canvases.

The next step is therefore not M4 (region ops) but finishing M3's readback
removal: make `commit` itself write tiles into the store, so a surface that has
been edited once is store-backed, and a stroke's commit becomes one mask plus N
blends. The measurement to repeat is the `end to end` and `second stroke` line
of `scripts/wasm-store-paint.html`; the number to beat is 2.5 ms blocked and
9.8 ms per stroke over store-backed tiles.

## What was verified, and with what

```
cd native/fx-tiles && CARGO_TARGET_DIR=E:\cargo-targets\lossy-wasm cargo test --features wasm-store
  test result: ok. 53 passed; 0 failed; 1 ignored

node scripts/wasm-store/build.mjs          # fx_tiles.wasm, 183 KiB
npx tsc --noEmit                           # clean

LOSSY_TEST_BASE_URL=http://localhost:5175 node scripts/run-browser-cdp-checks.mjs wasm-store-paint
  PASS 7 cases … ALL PASS
LOSSY_TEST_BASE_URL=http://localhost:5175 node scripts/run-browser-cdp-checks.mjs \
  wasm-store-blend wasm-store-regression residency-regression scratch-regression tiles-regression
  PASS 8 blits … / PASS 64 tiles … / PASS budget eviction … / PASS OPFS roundtrip … / PASS tile COW …
  all ALL PASS
```

The 53 Rust tests are the vendored Fotox suite plus the eleven `blend.rs` tests
from the first M3 slice. `blend_new` has no test of its own: it is the same
`apply_mask` those tests cover, and the gate exercises it on every tile whose
pixels the store has not seen yet, which is most of them.

Not measured in this session, and not claimed: anything about documents large
enough to make the store spill during a stroke, the cost of a stroke with a
selection, or how any of this behaves with `wasmStore` off (the flag path is
untouched, and the gates above run with it on only where they set it).
