# M4 — region operations without the 16384² wall

25 October 2026, branch `perf/wasm-tile-store`, after the M3 latency gate was
met (`1929cce`). M4 in the architecture note is "filters by block with halo,
selection masks as surfaces, flatten/export bands, mips", replacing E4,
Phase 3 and the `materialize` call sites. This file records what is done, how
it is checked, and what is left.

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

Not ported: position-dependent filters (no `halo`: Pixelate, Halftone,
Vignette, Ripple, Pixel Sort, …) still need the whole canvas, so they keep
working up to 16384 px and refuse inside a tiled selection with a message.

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

Not ported, each refusing with a message rather than ignoring the selection:
Copy/Cut/Layer via Copy, Fill, Select › Modify (expand, contract, border,
smooth), Select and Mask, a group's mask, and painting inside a tiled
selection (paint tools throw `SelectionClipUnavailable`, reported in the
status bar).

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

What the sweep still refuses above 16384 px, by name:

- painting inside a selection (brushes, erasers, shapes): the stroke buffer
  and the live preview need a clip cut per tile;
- the retouch tools (spot healing, blur, sharpen, smudge, dodge, burn,
  sponge, background eraser, history brush), which copy the whole surface;
- flood fills: paint bucket, magic eraser, magic wand (connectivity across
  tiles);
- Object Selection and Select › Subject (the models read 1:1 crops);
- position-dependent filters (no `halo`), Copy Merged, a whole-layer Copy
  without a selection, Select › Modify, Select and Mask, group masks from a
  tiled selection, merging layers with effects or adjustments;
- `prepareLayers` before every command makes all tiles of all layers hot,
  which on a really large document is a memory wall of its own;
- bands and mips in WASM, if measurement shows the JavaScript bands are the
  bottleneck on big exports.

## Running the gates

```powershell
$env:LOSSY_TEST_BASE_URL='http://localhost:5175'
node scripts/run-browser-cdp-checks.mjs tile-filters-regression selection-tiles-regression layer-tiles-regression wasm-filter-app
$env:LOSSY_TEST_TICKS='6000'   # the sweep runs ~140 commands and tools twice
node scripts/run-browser-cdp-checks.mjs huge-layer-sweep-regression
```
