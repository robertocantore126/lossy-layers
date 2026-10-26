# M4 — region operations without the 16384² wall

25 October 2026, branch `perf/wasm-tile-store`, after the M3 latency gate was
met (`1929cce`). M4 in the architecture note is "filters by block with halo,
selection masks as surfaces, flatten/export bands, mips", replacing E4,
Phase 3 and the `materialize` call sites. This file records what is done, how
it is checked, and what is left.

**26 October 2026, resumed after the interrupted pass** (supersedes the A6/A7
paragraphs and section 4 below where they disagree):

- Positional filters: Vignette, Tape bandwidth and Pixel sort now run per tile,
  byte-identical to `runFilter` (`positional-filters-parity-regression`, which
  also cuts a small layer into 512-px strip windows, the cut a layer above
  16384 px gets). Slice glitch and Pixelate are exact only while a strip spans
  the whole row (`Filter.wholeBands`): they run on layers up to 16384 px wide
  and are refused, by name, on wider ones. Halftone and Zoom blur stay
  refused (`tileUnproven`): they differ even with whole strips (12 channels
  max 8; up to 21078 channels max 42).
- Layer styles from crops (`boundedLayerStyles`, always on above 16384 px)
  are used only where a crop renders the same bytes (`styleBandExact`): all
  ten effect kinds and pattern/colour strokes are; Skia's dithered gradients
  (linear, radial, angle, reflected overlays and gradient strokes) are not,
  measured ±1 on opaque pixels and up to 255 under low alpha. Those keep the
  whole-layer path, and Copy Merged above 16384 px refuses them by name.
- Object Selection sources: `proxyOf` and the merged-band source drew every
  tile or band into a rounded rectangle, a grid warp of 1.13 mean / 84 max
  levels against one whole-image downscale (3000x2100 photo). They now draw
  whole proxy blocks from exact, tile-aligned source rectangles: within one
  level (mean 0.0002 and 0.0001). Model IoU is measured, not asserted:
  see `docs/handoff-log.md` (A7) for why 0.98 on one mask is below the
  measurement's own noise.
- The two NOT RUN sweep rows now have their own gate with the real models,
  `huge-object-selection-regression`: Select › Subject and an Object Selection
  rectangle on the 20000x1200 layer, no whole-layer read (`select.subject` is
  now `tileNative`). The bounded cascade (subject, SAM instance, depth,
  refiner) is the same `shapeAnswer` on a 1024-px working document.
- Final sweep: **28 plain** and **31 selection** ported edits, **6 REFUSED**.

**26 October 2026 continuation:** M4 is still **partial**. A1–A5 were
completed before this continuation (the last recorded suite was 50/50 and
the store flag group 7/7; those historical results are not a fresh run).
A6 added three byte-identical positional filters; four more positional
ports failed exact parity and retain their refusals. A7 has bounded sources
and a bounded model route, but no measured model IoU or complete cascade port.
A8 Copy Merged reads the selected region. See `docs/handoff-log.md` for the
step status and proposed exceptions. The older measurements below describe
the initial M4 implementation; the following updates supersede its remaining
work inventory.

### A6: positional filters

`Filter.applyAt` carries the block origin and full layer dimensions into
`filterSurface`. Ordered dither anchors the Bayer matrix; Scanlines anchors
row phase; Wave (`ripple`) computes its global sinusoid from tile coordinates
and samples from a finite displacement halo. Their
tile path retains the original canvas formula. The extended
`tile-filters-regression` checks the new positional cases byte for byte:
the final worker-enabled gate passes 20 filters, 32 whole-layer comparisons
and 18 selection comparisons, including Wave with both displacement axes
and nonzero phase and a vertical-only case. Pixelate's expanded parameter
coverage exposed additional mismatches and its tile port was removed.

Pixelate (grid), Halftone (grid), Vignette (layer centre/dimensions) and Zoom blur
(layer-centred resampling) were attempted but remain refused above the canvas
limit: exact parity failed, including after alternate coordinate/halo
implementations. Measured mismatches: Halftone 153 channels/max delta 16 with
larger halo, 45/max 8 with global CTM; Vignette 1/max 1 with both coordinate
methods; Zoom blur 9857/max 14 with local coordinates and 11557/max 29 with
global coordinates. Pixelate's expanded block-size cases also failed: size 3
had 123417 differing channels/max delta 85; size 7 had 3720/max 8; sizes 63/64
had 496/max 2. Its tile path was therefore removed. No tolerance was widened
to accept these ports.

Slice glitch and Tape bandwidth consume global/random row sequences, Pixel
sort needs full row runs. They
remain proposed exceptions: a tile seed would change the original pixels,
and global scanline/displacement streaming needs a separate algorithm.

### A7: bounded Object Selection and Subject — not closed

`src/tools/objectSource.ts` builds an input capped to 1024 on its longest side
using `proxyOf`; its rectangle remains in document coordinates. Prompt
coordinates scale independently by X/Y. Close-ups read an exact bounded
document region, and `objectMaskSurface` places a small model mask directly
into document tiles. Source revision and layer identity are checked after
asynchronous reads. A new click/cancel also invalidates pending source work.

`tileObjectSource` is default off below 16384 px; huge documents use the
bounded route automatically. That route calls the real prompt/subject models
and performs local guided refinement. It does **not** yet reproduce the
complete existing PhotoCraft/whole-subject/depth/refiner cascade on huge
documents. This is an implementation limit, not a validated equivalent.

`object-source-copy-regression` passes source/crop dimensions, prompt mapping,
byte-identical mask placement across tile edges, and a 20000-px source and
close-up with no whole-layer `materialize` or `ready`. It runs no inference;
the requested IoU >= 0.98 on three model results is **NOT RUN**. The large
layer sweep explicitly lists Object Selection and Subject as **NOT RUN**
(external model inference), separate from `WORKS` and `REFUSED`.

### A8: Copy Merged in a selected region

`copyRegion` renders the selected document rectangle with
`Compositor.compositeBandAsync`, intersects the selection in mask tiles and
returns the alpha-cropped clipboard canvas at the original document offset.
Document revision and selection version are checked before publication.
Masked layers warm their requested region instead of the whole surface.
`tileCopyMerged` is default off for small canvas selections; tiled selections
and huge documents use the bounded path automatically.

`object-source-copy-regression` passes exact old/new Copy Merged parity on a
1000x700 photograph with variable alpha, an offset multiply layer at partial
opacity and a soft selection, with both canvas and tiled selection masks.
It also copies a 300x300 selection from a 20000-px document without any
whole-layer `materialize` or `ready` call. Whole-document copying without a
selection still refuses when the document cannot fit a clipboard canvas.
Huge pixel layers with active styles retain an explicit Copy Merged refusal:
their global style preparation is not bounded by this change.

What the branch already had before this work, verified rather than redone:
band-composed flatten and thumbnails (`bandCompose`), streamed JPEG export
(`streamEncode`), the document-space tile pyramid (`tilePyramid`) as the mip
chain, and the 30000×20000 sparse-stroke app gate. Those are JavaScript bands,
not WASM bands; moving them into the store worker is a throughput item, not a
wall.

## 1. Filters per tile — done

`src/filters/tiled.ts`. Every filter that declares a `halo` (17 today) runs on
a tiled layer one 256² output tile at a time: the neighbouring tiles drawn into
a block, the layer edge repeated outward exactly as `clampedArea` does, the
filter run on the block, the centre kept. Nothing larger than
(256 + 2·halo)² is allocated. A selection is read into each tile from the
document-space mask (canvas or tiles); tiles outside it keep their identity.
Transparency lock is `Store.preserveAlpha` per tile. Uniform neighbourhoods of
a deterministic (`pure`) filter are computed once and shared.

App: `filterDialog.ts` uses it when `tileFilters` is on, when the selection is
tiled, and always for layers above 16384 px (where `materialize` throws). The
dialog previews a ≤ 4 MP proxy drawn tile by tile, shown enlarged through
`PixelPreview.scale` (the compositor builds the stand-in layer from property
descriptors, because spreading a tiled layer runs its `canvas` getter). The
removed refusal "Gaussian Blur with a selection … up to 16384 px" is now a
per-tile filter.

Gate `scripts/tile-filters-regression.html` (in `test:perf`):

- whole layer, 25 runs over all 17 halo filters at two settings, **byte-identical**
  to `runFilter` on the materialized canvas (Noise is random even against
  itself, so alpha only);
- feathered selection on an offset and a scaled layer, 12 runs, byte-identical
  to `runFilter` + `mixInto`; untouched tiles keep identity; an empty selection
  declines;
- transparency lock byte-identical; cancellation stops after the current tile;
- a 20000×600 strip that `materialize` refuses: 237 tiles in 0.3 s, the largest
  canvas a tile plus halo, the left 2800 px byte-identical to `runFilter` on a
  crop;
- the app: Apply Filter as one undoable step without `materialize`, and the
  Emboss dialog on the strip previewing at 58 % and applying per tile.

Positional filter status is updated in A6 above. The three exact ports use
`applyAt`; the remaining filters retain their named refusals.

## 2. Selection as tiles — core done

`src/core/selectionTiles.ts`, `Selection` in `selection.ts`. Above 16384 px
(or with `tileSelection`) the selection is a white-on-transparent mask cut
into tiles: a tile wholly selected is one solid word, a tile outside does not
exist. A rectangle on a 30000×20000 document costs its edge tiles; Select All
is 9322 solid tiles and no bitmap. Tile operations are asynchronous and run in
order on one chain; history snapshots capture that chain, so undo and redo work
while one is still settling; `ready()` gives the settled tiles and
`onSettled` redraws the ants and the menus.

Ported on tiles: rectangle, ellipse (with and without antialiasing), lasso
and polygonal/magnetic lasso shapes; replace/add/subtract/intersect; invert;
feather; Hard Edge; fitted canvases (wand, SAM, Subject masks); bounds; the
marching ants (traced from a 1024-px copy drawn from the tiles); crop; flip;
Clear (Delete) and Layer Mask from Selection on tiled layers, per tile;
filters inside the selection. Loops give the event loop a turn every ~12 ms.

Gate `scripts/selection-tiles-regression.html` (in `test:perf`), canvas
selection as the reference on a 1000×700 document:

- the four ops, invert, two feathers and a fitted canvas, from the same
  rasterized inputs: **byte-identical** at every step;
- shapes rasterized per tile: rectangle exact; antialiased path edges differ
  only on edge pixels (Skia's supersampled coverage depends on the device clip:
  up to 32–48 levels on CPU raster, 1 on GPU), selected area within 0.03 %;
- flip, crop shift, layer-space mask tiles, filter inside the selection, Clear
  and Layer Mask: byte-identical; undo and redo restore tiled selections;
- Pixelate refuses inside a tiled selection instead of filtering everything;
- 30000×20000: select all, rectangle minus ellipse, feather 20, invert in
  ~6–7 s with the main thread responsive, largest canvas the 1024×683 outline
  copy.

Checked in the running app (dev server, `tileSelection` + `tileFilters`):
a rectangle plus ellipse selection is tiled and outlined; Gaussian Blur inside
it changed 244 437 composited pixels, none outside the selection; Pixelate
refused.

Two bugs found while checking, both fixed: a surface built by `clone()` kept
the source's raster cache, so `materialize()` returned the old pixels after
tiles were replaced; and new surfaces need `markDirty` on their identity or the
compositor's content bounds see them empty.

Since the initial report, A1–A5 ported Copy/Cut/Layer via Copy, Fill,
Select > Modify (expand, contract, border, smooth), painting inside tiled
selections, retouch tools and tile flood tools. Their recorded parity gates
are in `handoff-log.md`. Select and Mask and a group's mask remain exceptions.

## 3. Whole-layer reads — swept, ported or refused by name

The 27 `materialize` call sites were not the real list: the wall is the
`layer.canvas` getter, which any code can reach. So the app itself was swept:
`scripts/huge-layer-sweep-regression.html` (run on its own, it needs `LOSSY_TEST_TICKS=6000`) runs every enabled
command and every tool on a 20000×1200 photographic layer, once without and
once inside a (tiled) selection, and asserts that nothing throws past the app,
that every whole-layer `materialize` comes with a named refusal in the status
bar, and that the ported edits change the document.

Ported, in `src/core/tiles/ops.ts` (`flipTiles`, `fillTiles`, `eraseTiles`,
`paintTiles`) and the store: Flip Layer and Flip Canvas; Edit › Fill (plain,
in a selection, Lock Transparent Pixels); Clear; Cut and Layer via Copy/Cut
(the cut per tile, the copy read only over the selected box); Copy in a
selection; Merge Down (offsets, opacity, blend, masks); the gradient (no live
preview above 16384 px, applied per tile on release, selection included);
the shape tools (a buffer the size of the shape, committed into the tiles);
adjustment layers and Add Mask (an all-white fill surface instead of a
document-sized canvas). Gate `scripts/layer-tiles-regression.html` compares
each with its one-canvas version on a 1000×700 document: byte-identical,
except the gradient, whose per-tile float position put 1 of 2.8 M channels
one level apart (declared tolerance: 1 level, 0.001 %).

Fixed on the way: a stale filter preview made the compositor spread the
layer (`{...layer}` runs the `canvas` getter); the preview stand-in is now
built from descriptors. `CanvasWall` (surface.ts) is the typed error a
too-large `materialize` throws; `App.dispatch` reports it and cancels the
gesture instead of leaving a tool half-started. Tiled selection bounds for
pixel edits count any alpha (the UI's floor of 8 cut faint feathers off).

## 4. What is left of M4

Remaining proposed exceptions, to review against the final sweep output:

- Pixelate, Halftone, Vignette and Zoom blur: byte parity not met (measurements above).
- Slice glitch, Tape bandwidth and Pixel sort: global/random row work
  needs a separate bounded implementation.
- Whole-layer Copy without a selection when it exceeds a clipboard canvas;
  selected Copy Merged with active styles on huge pixel layers.
- Select and Mask, group masks from a tiled selection, and merging layers
  with effects or adjustments: retained named refusals.
- Object Selection/Subject inference and full cascade equivalence remain
  unverified; the sweep reports them as NOT RUN, not as successful ports.
- Bands and mips still use JavaScript. WASM migration remains a measured
  throughput item, not an achieved M4 claim.

The final large-layer sweep passes: **25 plain** and **28 selection** ported
edits, with **10 REFUSED rows** and the two model operations explicitly
**NOT RUN** for each pass. All tile-native commands report zero whole-layer
`ready()` calls. The selected Cut warms 100 tiles; selected Copy Merged
adds zero measured warmed tiles in this sweep. The exact log is
`docs/huge-layer-sweep-2026-10-26.txt`. This is a headless command/tool gate,
not an interactive UI smoke test or a fresh complete regression suite.
The inference/cascade gap and retained parity failures mean this report
does not declare M4 closed.

## Running the gates

```powershell
$env:LOSSY_TEST_BASE_URL='http://localhost:5175'
node scripts/run-browser-cdp-checks.mjs tile-filters-regression selection-tiles-regression layer-tiles-regression wasm-filter-app
$env:LOSSY_TEST_TICKS='6000'   # the sweep runs ~140 commands and tools twice
node scripts/run-browser-cdp-checks.mjs huge-layer-sweep-regression
```
